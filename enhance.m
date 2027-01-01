// Cleans up and enlarges low-resolution video. Small videos go through a neural network made for
// damaged pictures (models/, on the Neural Engine with the graphics chip helping), larger ones
// through Apple's built-in upscaler.
// The result is sharpened and its banding smoothed on the graphics chip. Needs macOS 26 and Apple
// silicon. The server compiles this file by itself; if that fails it uses its simpler method.
//
//   enhance <noise 0-1> <sharpen 0-1> [folder with compiled models]   YUV4MPEG from stdin to stdout
//   enhance compile <model.mlpackage> <model.mlmodelc>
//   enhance prepare <folder with compiled models>
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <VideoToolbox/VTFrameProcessor_LowLatencySuperResolutionScaler.h>
#import <CoreVideo/CoreVideo.h>
#import <Metal/Metal.h>
#import <CoreML/CoreML.h>
#import <simd/simd.h>

static const OSType PLAIN = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
static const OSType PACKED = 641234480; // '&8v0', the graphics chip's own format; the noise filter takes nothing else

static FILE *problems; // the system's own chatter on stderr is dropped

static void fail(NSString *what) {
  fprintf(problems, "enhance: %s\n", what.UTF8String);
  fflush(problems);
  exit(3);
}

/* ---------- Buffers ---------- */

#define PB(x) ((__bridge CVPixelBufferRef)(x))

static CVPixelBufferPoolRef makePool(size_t w, size_t h, OSType format, NSDictionary *needs) {
  NSMutableDictionary *want = [NSMutableDictionary dictionaryWithDictionary:needs ?: @{}];
  want[(id)kCVPixelBufferWidthKey] = @(w);
  want[(id)kCVPixelBufferHeightKey] = @(h);
  want[(id)kCVPixelBufferPixelFormatTypeKey] = @(format);
  want[(id)kCVPixelBufferIOSurfacePropertiesKey] = @{};
  want[(id)kCVPixelBufferMetalCompatibilityKey] = @YES;
  CVPixelBufferPoolRef pool = NULL;
  if (CVPixelBufferPoolCreate(NULL, NULL, (__bridge CFDictionaryRef)want, &pool)) fail(@"no buffer pool");
  return pool;
}

static id makeBuffer(CVPixelBufferPoolRef pool) {
  CVPixelBufferRef buffer = NULL;
  if (CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &buffer)) fail(@"no buffer");
  return CFBridgingRelease(buffer);
}

static VTPixelTransferSessionRef transfer;

// Copies into another format or size, on the hardware scaler.
static id copyTo(id source, CVPixelBufferPoolRef pool) {
  id target = makeBuffer(pool);
  static NSLock *one;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ one = [NSLock new]; });
  [one lock];
  OSStatus problem = VTPixelTransferSessionTransferImage(transfer, PB(source), PB(target));
  [one unlock];
  if (problem) fail(@"copy failed");
  return target;
}

static VTFrameProcessorFrame *asFrame(id buffer, long index) {
  return [[VTFrameProcessorFrame alloc] initWithBuffer:PB(buffer) presentationTimeStamp:CMTimeMake(index, 30)];
}

/* ---------- Reading and writing ---------- */

static BOOL readLine(char *line, size_t size) {
  if (!fgets(line, (int)size, stdin)) return NO;
  line[strcspn(line, "\n")] = 0;
  return YES;
}

static BOOL readFrame(id buffer, size_t w, size_t h, uint8_t *chroma) {
  char line[256];
  if (!readLine(line, sizeof line) || strncmp(line, "FRAME", 5)) return NO;
  size_t cw = (w + 1) / 2, ch = (h + 1) / 2;
  CVPixelBufferLockBaseAddress(PB(buffer), 0);
  uint8_t *luma = CVPixelBufferGetBaseAddressOfPlane(PB(buffer), 0);
  size_t lumaStep = CVPixelBufferGetBytesPerRowOfPlane(PB(buffer), 0);
  BOOL ok = YES;
  for (size_t y = 0; y < h && ok; y++) ok = fread(luma + y * lumaStep, 1, w, stdin) == w;
  ok = ok && fread(chroma, 1, 2 * cw * ch, stdin) == 2 * cw * ch;
  uint8_t *pairs = CVPixelBufferGetBaseAddressOfPlane(PB(buffer), 1);
  size_t pairStep = CVPixelBufferGetBytesPerRowOfPlane(PB(buffer), 1);
  for (size_t y = 0; y < ch && ok; y++) {
    const uint8_t *u = chroma + y * cw, *v = u + cw * ch;
    uint8_t *row = pairs + y * pairStep;
    for (size_t x = 0; x < cw; x++) { row[2 * x] = u[x]; row[2 * x + 1] = v[x]; }
  }
  CVPixelBufferUnlockBaseAddress(PB(buffer), 0);
  return ok;
}

static BOOL writeFrame(id buffer, size_t w, size_t h, uint8_t *chroma) {
  size_t cw = w / 2, ch = h / 2;
  CVPixelBufferLockBaseAddress(PB(buffer), kCVPixelBufferLock_ReadOnly);
  BOOL ok = fputs("FRAME\n", stdout) >= 0;
  const uint8_t *luma = CVPixelBufferGetBaseAddressOfPlane(PB(buffer), 0);
  size_t lumaStep = CVPixelBufferGetBytesPerRowOfPlane(PB(buffer), 0);
  for (size_t y = 0; y < h && ok; y++) ok = fwrite(luma + y * lumaStep, 1, w, stdout) == w;
  const uint8_t *pairs = CVPixelBufferGetBaseAddressOfPlane(PB(buffer), 1);
  size_t pairStep = CVPixelBufferGetBytesPerRowOfPlane(PB(buffer), 1);
  for (size_t y = 0; y < ch; y++) {
    uint8_t *u = chroma + y * cw, *v = u + cw * ch;
    const uint8_t *row = pairs + y * pairStep;
    for (size_t x = 0; x < cw; x++) { u[x] = row[2 * x]; v[x] = row[2 * x + 1]; }
  }
  ok = ok && fwrite(chroma, 1, 2 * cw * ch, stdout) == 2 * cw * ch;
  CVPixelBufferUnlockBaseAddress(PB(buffer), kCVPixelBufferLock_ReadOnly);
  return ok;
}

/* ---------- Sharpening and smoothing, on the graphics chip ---------- */

static NSString *const shader = @"\n\
#include <metal_stdlib>\n\
using namespace metal;\n\
static float hash(uint2 p, uint s) { uint h = p.x * 374761393u + p.y * 668265263u + s * 2246822519u; h = (h ^ (h >> 13)) * 1274126177u; return float((h ^ (h >> 16)) & 0xffffu) / 65535.0; }\n\
kernel void finish(texture2d<float, access::read> in [[texture(0)]], texture2d<float, access::write> out [[texture(1)]],\n\
                   constant float &amount [[buffer(0)]], constant uint &seed [[buffer(1)]], uint2 at [[thread_position_in_grid]]) {\n\
  int2 top = int2(in.get_width(), in.get_height()) - 1, p = int2(at);\n\
  if (p.x > top.x || p.y > top.y) return;\n\
  #define AT(x, y) in.read(uint2(clamp(p + int2(x, y), int2(0), top))).r\n\
  float e = AT(0, 0);\n\
  // Flat areas: average with points further away, which hides the steps in skies and walls.\n\
  float angle = hash(at, 0) * 6.2831853, reach = 4.0 + 12.0 * hash(at, 1);\n\
  int2 d = int2(round(float2(cos(angle), sin(angle)) * reach));\n\
  float f1 = AT(d.x, d.y), f2 = AT(-d.x, -d.y), f3 = AT(-d.y, d.x), f4 = AT(d.y, -d.x);\n\
  float far = max(max(abs(f1 - e), abs(f2 - e)), max(abs(f3 - e), abs(f4 - e)));\n\
  float result;\n\
  if (far < 3.5 / 255.0) result = (f1 + f2 + f3 + f4 + e) / 5.0;\n\
  else {\n\
    // Contrast-adaptive sharpening: strong on soft detail, weak where there is already contrast.\n\
    float b = AT(0, -1), dd = AT(-1, 0), f = AT(1, 0), h = AT(0, 1);\n\
    float a = AT(-1, -1), c = AT(1, -1), g = AT(-1, 1), i = AT(1, 1);\n\
    float low = min(min(min(b, dd), min(f, h)), e), high = max(max(max(b, dd), max(f, h)), e);\n\
    low += min(low, min(min(a, c), min(g, i))); high += max(high, max(max(a, c), max(g, i)));\n\
    float w = sqrt(saturate(min(low, 2.0 - high) / max(high, 1e-4))) * -1.0 / mix(8.0, 5.0, amount);\n\
    float sharp = ((b + dd + f + h) * w + e) / (1.0 + 4.0 * w);\n\
    // Leave faint differences alone: they are leftover noise, not detail.\n\
    float contrast = (high - low) * 0.5;\n\
    result = mix(e, sharp, smoothstep(2.0 / 255.0, 10.0 / 255.0, contrast) * min(1.0, amount * 2.0));\n\
  }\n\
  result += (hash(at, seed) - 0.5) / 255.0;\n\
  out.write(float4(clamp(result, 16.0 / 255.0, 235.0 / 255.0)), at);\n\
}\n\
// Video colours to the network's: red, green and blue planes below each other. Past the picture, its edge repeats.\n\
kernel void toPlanes(texture2d<float, access::read> luma [[texture(0)]], texture2d<float, access::sample> chroma [[texture(1)]],\n\
                     texture2d<float, access::write> out [[texture(2)]], uint2 at [[thread_position_in_grid]]) {\n\
  constexpr sampler smooth(filter::linear, address::clamp_to_edge);\n\
  uint rows = out.get_height() / 3;\n\
  uint2 size = uint2(luma.get_width(), luma.get_height()), p = min(at, size - 1);\n\
  float y = (luma.read(p).r * 255.0 - 16.0) / 219.0;\n\
  float2 c = (chroma.sample(smooth, (float2(p) + 0.5) / float2(size)).rg * 255.0 - 128.0) / 224.0;\n\
  float3 rgb = saturate(float3(y + 1.5748 * c.y, y - 0.1873 * c.x - 0.4681 * c.y, y + 1.8556 * c.x));\n\
  for (uint i = 0; i < 3; i++) out.write(float4(rgb[i]), uint2(at.x, at.y + i * rows));\n\
}\n\
static float3 cubic(texture2d<float, access::read> in, float2 p, int2 size, int rows) {\n\
  float2 base = floor(p - 0.5), t = p - 0.5 - base;\n\
  float2 w[4] = { t * (-0.5 + t * (1.0 - 0.5 * t)), 1.0 + t * t * (-2.5 + 1.5 * t), t * (0.5 + t * (2.0 - 1.5 * t)), t * t * (-0.5 + 0.5 * t) };\n\
  float3 sum = 0;\n\
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {\n\
    int2 q = clamp(int2(base) + int2(i - 1, j - 1), int2(0), size - 1);\n\
    float weight = w[i].x * w[j].y;\n\
    for (int k = 0; k < 3; k++) sum[k] += weight * in.read(uint2(q.x, q.y + k * rows)).r;\n\
  }\n\
  return saturate(sum);\n\
}\n\
// And back, at the final size. `used` is the part of the network's canvas that holds the picture.\n\
kernel void fromPlanes(texture2d<float, access::read> in [[texture(0)]], texture2d<float, access::write> luma [[texture(1)]],\n\
                       texture2d<float, access::write> chroma [[texture(2)]], constant uint2 &used [[buffer(0)]], uint2 at [[thread_position_in_grid]]) {\n\
  const float3 grey = float3(0.2126, 0.7152, 0.0722);\n\
  float2 step = float2(used) / float2(luma.get_width(), luma.get_height());\n\
  int rows = in.get_height() / 3;\n\
  luma.write(float4((16.0 + 219.0 * dot(cubic(in, (float2(at) + 0.5) * step, int2(used), rows), grey)) / 255.0), at);\n\
  if (at.x % 2 == 0 && at.y % 2 == 0) {\n\
    float3 rgb = cubic(in, (float2(at) + 1.0) * step, int2(used), rows);\n\
    float y = dot(rgb, grey);\n\
    chroma.write(float4((128.0 + 224.0 * (rgb.b - y) / 1.8556) / 255.0, (128.0 + 224.0 * (rgb.r - y) / 1.5748) / 255.0, 0, 0), at / 2);\n\
  }\n\
}";

static id<MTLCommandQueue> queue;
static id<MTLComputePipelineState> finishing, toPlanes, fromPlanes;
static CVMetalTextureCacheRef textures;

static id<MTLTexture> plane(id buffer, int index, NSMutableArray *keep) {
  CVMetalTextureRef texture = NULL;
  CVReturn problem;
  BOOL planar = CVPixelBufferIsPlanar(PB(buffer));
  size_t w = planar ? CVPixelBufferGetWidthOfPlane(PB(buffer), index) : CVPixelBufferGetWidth(PB(buffer));
  size_t h = planar ? CVPixelBufferGetHeightOfPlane(PB(buffer), index) : CVPixelBufferGetHeight(PB(buffer));
  MTLPixelFormat format = !planar ? MTLPixelFormatR16Float : index ? MTLPixelFormatRG8Unorm : MTLPixelFormatR8Unorm;
  NSDictionary *use = @{(id)kCVMetalTextureUsage: @(MTLTextureUsageShaderRead | MTLTextureUsageShaderWrite)};
  @synchronized (queue) { // several threads share the cache
    problem = CVMetalTextureCacheCreateTextureFromImage(NULL, textures, PB(buffer), (__bridge CFDictionaryRef)use, format, w, h, index, &texture);
  }
  if (problem) fail(@"no texture");
  [keep addObject:CFBridgingRelease(texture)];
  return CVMetalTextureGetTexture(texture);
}

static id finish(id source, CVPixelBufferPoolRef pool, float sharpen, uint32_t seed) {
  id target = makeBuffer(pool);
  NSMutableArray *keep = [NSMutableArray array];
  id<MTLCommandBuffer> commands = [queue commandBuffer];
  id<MTLComputeCommandEncoder> compute = [commands computeCommandEncoder];
  id<MTLTexture> in = plane(source, 0, keep);
  [compute setComputePipelineState:finishing];
  [compute setTexture:in atIndex:0];
  [compute setTexture:plane(target, 0, keep) atIndex:1];
  [compute setBytes:&sharpen length:sizeof sharpen atIndex:0];
  [compute setBytes:&seed length:sizeof seed atIndex:1];
  [compute dispatchThreads:MTLSizeMake(in.width, in.height, 1) threadsPerThreadgroup:MTLSizeMake(32, 8, 1)];
  [compute endEncoding];
  id<MTLBlitCommandEncoder> blit = [commands blitCommandEncoder];
  [blit copyFromTexture:plane(source, 1, keep) toTexture:plane(target, 1, keep)];
  [blit endEncoding];
  [commands commit];
  [commands waitUntilCompleted];
  if (commands.error) fail(commands.error.localizedDescription);
  return target;
}

static void onGraphics(id<MTLComputePipelineState> program, NSArray<id<MTLTexture>> *pictures, NSMutableArray *keep, size_t w, size_t h, simd_uint2 used) {
  id<MTLCommandBuffer> commands = [queue commandBuffer];
  id<MTLComputeCommandEncoder> compute = [commands computeCommandEncoder];
  [compute setComputePipelineState:program];
  for (NSUInteger i = 0; i < pictures.count; i++) [compute setTexture:pictures[i] atIndex:i];
  [compute setBytes:&used length:sizeof used atIndex:0];
  [compute dispatchThreads:MTLSizeMake(w, h, 1) threadsPerThreadgroup:MTLSizeMake(32, 8, 1)];
  [compute endEncoding];
  [commands commit];
  [commands waitUntilCompleted];
  if (commands.error) fail(commands.error.localizedDescription);
  [keep removeAllObjects];
}

/* ---------- The neural network ---------- */

// Each model holds the same network for several picture sizes; a picture uses the smallest that fits.
typedef struct { int w, h; } PictureSize;
typedef struct { const char *name; int factor; double pixelsPerSecond; PictureSize sizes[12]; } Network;
static const Network networks[] = {
  { "small", 4, 352 * 288 * 30.5, { {320, 240}, {352, 288}, {400, 304}, {240, 320}, {288, 352} } },
  { "medium", 2, 720 * 576 * 30.5, { {480, 368}, {640, 368}, {640, 480}, {720, 480}, {856, 480}, {720, 576}, {368, 480}, {368, 640}, {480, 640}, {480, 856} } },
};

static MLModel *model;
static NSString *modelFile;
static int factor;
static PictureSize canvas;

// The very first load of a model fails if another program is loading it too, so `prepare` has to run first.
static MLModel *loadModel(NSString *file, PictureSize size, MLComputeUnits units) {
  MLModelConfiguration *config = [MLModelConfiguration new];
  config.computeUnits = units;
  config.functionName = [NSString stringWithFormat:@"s%dx%d", size.w, size.h];
  return [MLModel modelWithContentsOfURL:[NSURL fileURLWithPath:file] configuration:config error:nil];
}

static void chooseNetwork(NSString *folder, size_t w, size_t h, double fps) {
  for (size_t n = 0; n < sizeof networks / sizeof *networks && !model; n++) {
    const Network *each = &networks[n];
    PictureSize best = {0, 0};
    for (const PictureSize *s = each->sizes; s->w; s++)
      if (w <= s->w && h <= s->h && (!best.w || s->w * s->h < best.w * best.h)) best = *s;
    if (!best.w || w * h * fps > each->pixelsPerSecond) continue;
    NSString *file = [folder stringByAppendingPathComponent:[NSString stringWithFormat:@"%s.mlmodelc", each->name]];
    if (![NSFileManager.defaultManager fileExistsAtPath:file]) continue;
    model = loadModel(file, best, MLComputeUnitsCPUAndNeuralEngine);
    if (!model) { fprintf(problems, "enhance: could not load %s, using Apple's upscaler\n", each->name); continue; }
    factor = each->factor;
    canvas = best;
    modelFile = file;
  }
}

static MLMultiArray *asArray(id buffer, int w, int h) {
  return [[MLMultiArray alloc] initWithPixelBuffer:PB(buffer) shape:@[@1, @3, @(h), @(w)]];
}

static id throughNetwork(MLModel *network, id picture, CVPixelBufferPoolRef inPool, CVPixelBufferPoolRef outPool, CVPixelBufferPoolRef output) {
  NSMutableArray *keep = [NSMutableArray array];
  size_t w = CVPixelBufferGetWidth(PB(picture)), h = CVPixelBufferGetHeight(PB(picture));
  id in = makeBuffer(inPool), out = makeBuffer(outPool), final = makeBuffer(output);
  onGraphics(toPlanes, @[plane(picture, 0, keep), plane(picture, 1, keep), plane(in, 0, keep)], keep, canvas.w, canvas.h, (simd_uint2){0, 0});

  NSError *error = nil;
  MLPredictionOptions *options = [MLPredictionOptions new];
  options.outputBackings = @{@"y": asArray(out, canvas.w * factor, canvas.h * factor)};
  MLDictionaryFeatureProvider *features = [[MLDictionaryFeatureProvider alloc] initWithDictionary:@{@"x": asArray(in, canvas.w, canvas.h)} error:&error];
  id<MLFeatureProvider> result = features ? [network predictionFromFeatures:features options:options error:&error] : nil;
  if (!result) fail(error.localizedDescription);
  CVPixelBufferRef actual = [result featureValueForName:@"y"].multiArrayValue.pixelBuffer;
  if (!actual) fail(@"the network's answer is not a picture");

  onGraphics(fromPlanes, @[plane((__bridge id)actual, 0, keep), plane(final, 0, keep), plane(final, 1, keep)], keep,
    CVPixelBufferGetWidth(PB(final)), CVPixelBufferGetHeight(PB(final)), (simd_uint2){(uint)w * factor, (uint)h * factor});
  return final;
}

/* ---------- Passing frames between threads ---------- */

// Reading, enlarging and writing run side by side, so the Neural Engine never waits for the others.
@interface Belt : NSObject { NSMutableArray *items; NSCondition *changed; BOOL closed; }
@end
@implementation Belt
- (instancetype)init { if ((self = [super init])) { items = [NSMutableArray array]; changed = [NSCondition new]; } return self; }
- (void)put:(id)item {
  [changed lock];
  while (items.count >= 3) [changed wait];
  [items addObject:item];
  [changed broadcast];
  [changed unlock];
}
- (void)close { [changed lock]; closed = YES; [changed broadcast]; [changed unlock]; }
- (id)take {
  [changed lock];
  while (!items.count && !closed) [changed wait];
  id item = items.firstObject;
  if (item) [items removeObjectAtIndex:0];
  [changed broadcast];
  [changed unlock];
  return item;
}
@end

// Several workers enlarge frames at once and finish them in any order; they leave here in the right one.
@interface Sorter : NSObject { NSMutableDictionary<NSNumber *, id> *items; NSCondition *changed; long next, end; }
@end
@implementation Sorter
- (instancetype)init { if ((self = [super init])) { items = [NSMutableDictionary dictionary]; changed = [NSCondition new]; end = LONG_MAX; } return self; }
- (void)put:(id)item at:(long)index {
  [changed lock];
  while (index >= next + 24) [changed wait]; // enough for the Neural Engine to go on while the graphics chip does one
  items[@(index)] = item;
  [changed broadcast];
  [changed unlock];
}
- (void)endAt:(long)index { [changed lock]; end = MIN(end, index); [changed broadcast]; [changed unlock]; }
- (id)take {
  [changed lock];
  while (!items[@(next)] && next < end) [changed wait];
  id item = items[@(next)];
  [items removeObjectForKey:@(next)];
  next++;
  [changed broadcast];
  [changed unlock];
  return item;
}
@end

/* ---------- Main ---------- */

int main(int argc, char **argv) {
  @autoreleasepool {
    problems = fdopen(dup(STDERR_FILENO), "w");
    freopen("/dev/null", "w", stderr);
    if (argc == 4 && !strcmp(argv[1], "compile")) {
      NSError *problem = nil;
      NSURL *made = [MLModel compileModelAtURL:[NSURL fileURLWithPath:@(argv[2])] error:&problem];
      if (!made || ![NSFileManager.defaultManager moveItemAtURL:made toURL:[NSURL fileURLWithPath:@(argv[3])] error:&problem]) fail(problem.localizedDescription);
      return 0;
    }
    if (argc == 3 && !strcmp(argv[1], "prepare")) {
      // Loads every size once, so the system has them ready and videos start quickly.
      for (size_t n = 0; n < sizeof networks / sizeof *networks; n++) {
        NSString *file = [@(argv[2]) stringByAppendingPathComponent:[NSString stringWithFormat:@"%s.mlmodelc", networks[n].name]];
        if (![NSFileManager.defaultManager fileExistsAtPath:file]) continue;
        for (const PictureSize *s = networks[n].sizes; s->w; s++) @autoreleasepool {
          if (!loadModel(file, *s, MLComputeUnitsCPUAndNeuralEngine)) fail([@"could not load " stringByAppendingString:file]);
        }
      }
      return 0;
    }
    if (argc != 3 && argc != 4) fail(@"usage: enhance <noise 0-1> <sharpen 0-1> [models]");
    if (@available(macOS 26.0, *)) {} else fail(@"needs macOS 26");
    float noise = atof(argv[1]), sharpen = atof(argv[2]);

    setvbuf(stdin, NULL, _IOFBF, 1 << 20);
    setvbuf(stdout, NULL, _IOFBF, 1 << 20);
    char header[512], rate[64] = "F30:1";
    size_t w = 0, h = 0;
    if (!readLine(header, sizeof header) || strncmp(header, "YUV4MPEG2 ", 10)) fail(@"no video came in");
    for (char *part = strtok(header, " "); part; part = strtok(NULL, " ")) {
      if (part[0] == 'W') w = strtoul(part + 1, NULL, 10);
      if (part[0] == 'H') h = strtoul(part + 1, NULL, 10);
      if (part[0] == 'F') strlcpy(rate, part, sizeof rate);
      if (part[0] == 'C' && strncmp(part, "C420", 4)) fail(@"unexpected colour format");
    }
    if (w < 16 || h < 16 || w % 2 || h % 2 || w > 1920 || h > 1920) fail(@"unexpected size");

    // Enlarge to fit 1920x1080 (or 1080x1920), at most 4 times.
    double scale = MIN(4.0, MIN(1920.0 / MAX(w, h), 1080.0 / MIN(w, h)));
    if (scale <= 1) fail(@"already large");
    size_t outW = (size_t)(w * scale / 2 + 1e-6) * 2, outH = (size_t)(h * scale / 2 + 1e-6) * 2;

    NSError *error = nil;
    if (VTPixelTransferSessionCreate(NULL, &transfer)) fail(@"no hardware scaler");
    VTSessionSetProperty(transfer, kVTPixelTransferPropertyKey_ScalingMode, kVTScalingMode_Normal);
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    queue = [device newCommandQueue];
    id<MTLLibrary> library = [device newLibraryWithSource:shader options:nil error:&error];
    if (!library) fail(error.localizedDescription);
    id<MTLComputePipelineState> (^program)(NSString *) = ^(NSString *name) {
      return [device newComputePipelineStateWithFunction:[library newFunctionWithName:name] error:nil];
    };
    finishing = program(@"finish"); toPlanes = program(@"toPlanes"); fromPlanes = program(@"fromPlanes");
    if (!finishing || !toPlanes || !fromPlanes || CVMetalTextureCacheCreate(NULL, NULL, device, NULL, &textures)) fail(@"no graphics chip");

    CVPixelBufferPoolRef input = makePool(w, h, PLAIN, nil), output = makePool(outW, outH, PLAIN, nil);
    int per = 30, second = 1;
    sscanf(rate, "F%d:%d", &per, &second);
    if (argc == 4) chooseNetwork(@(argv[3]), w, h, (double)per / MAX(second, 1));

    if (model) sharpen *= 0.5; // the network's picture is already crisp

    VTFrameProcessor *upscaler = nil;
    CVPixelBufferPoolRef upIn, upOut;
    if (model) {
      upIn = makePool(canvas.w, canvas.h * 3, kCVPixelFormatType_OneComponent16Half, nil);
      upOut = makePool(canvas.w * factor, canvas.h * 3 * factor, kCVPixelFormatType_OneComponent16Half, nil);
    } else {
      // Apple's upscaler offers fixed steps. Take the one that gets there, or the largest.
      if (!VTLowLatencySuperResolutionScalerConfiguration.isSupported) fail(@"not supported on this Mac");
      float step = 0;
      NSArray *steps = [VTLowLatencySuperResolutionScalerConfiguration supportedScaleFactorsForFrameWidth:w frameHeight:h];
      for (NSNumber *each in [steps sortedArrayUsingSelector:@selector(compare:)]) {
        step = each.floatValue;
        if (step >= scale * 0.85) break;
      }
      if (!step) fail(@"size not supported");
      VTLowLatencySuperResolutionScalerConfiguration *config =
        [[VTLowLatencySuperResolutionScalerConfiguration alloc] initWithFrameWidth:w frameHeight:h scaleFactor:step];
      upscaler = [VTFrameProcessor new];
      if (![upscaler startSessionWithConfiguration:config error:&error]) fail(error.localizedDescription);
      upIn = makePool(w, h, PLAIN, config.sourcePixelBufferAttributes);
      upOut = makePool(lround(w * step), lround(h * step), PLAIN, config.destinationPixelBufferAttributes);
    }

    // Noise is told from detail by comparing neighbouring frames. Optional: some sizes are not supported.
    VTFrameProcessor *cleaner = nil;
    CVPixelBufferPoolRef cleanIn = NULL, cleanOut = NULL;
    if (noise > 0 && VTTemporalNoiseFilterConfiguration.isSupported) {
      VTTemporalNoiseFilterConfiguration *config =
        [[VTTemporalNoiseFilterConfiguration alloc] initWithFrameWidth:w frameHeight:h sourcePixelFormat:PACKED];
      VTFrameProcessor *processor = [VTFrameProcessor new];
      if (config && [processor startSessionWithConfiguration:config error:nil]) {
        cleaner = processor;
        cleanIn = makePool(w, h, PACKED, config.sourcePixelBufferAttributes);
        cleanOut = makePool(w, h, PACKED, config.destinationPixelBufferAttributes);
      }
    }

    uint8_t *inChroma = malloc(w * h), *outChroma = malloc(outW * outH);
    printf("YUV4MPEG2 W%zu H%zu %s Ip A1:1 C420jpeg\n", outW, outH, rate);

    Belt *cleaned = [Belt new];
    Sorter *enlarged = [Sorter new];
    [NSThread detachNewThreadWithBlock:^{
      NSMutableArray *waiting = [NSMutableArray array]; // the current frame and up to two after it
      id previous = nil;
      BOOL ended = NO;
      for (long index = 0; ; index++) {
        @autoreleasepool {
          while (!ended && waiting.count < (cleaner ? 3 : 1)) {
            id buffer = makeBuffer(input);
            if (readFrame(buffer, w, h, inChroma)) [waiting addObject:cleaner ? copyTo(buffer, cleanIn) : buffer];
            else ended = YES;
          }
          if (!waiting.count) break;
          id current = waiting[0], picture = current;
          [waiting removeObjectAtIndex:0];

          if (cleaner && (previous || waiting.count)) {
            NSError *problem = nil;
            NSMutableArray *next = [NSMutableArray array];
            for (id each in waiting) [next addObject:asFrame(each, index + 1 + (long)next.count)];
            picture = makeBuffer(cleanOut);
            VTTemporalNoiseFilterParameters *parameters = [[VTTemporalNoiseFilterParameters alloc]
              initWithSourceFrame:asFrame(current, index) nextFrames:next previousFrames:previous ? @[asFrame(previous, index - 1)] : @[]
              destinationFrame:asFrame(picture, index) filterStrength:noise hasDiscontinuity:index == 0];
            if (![cleaner processWithParameters:parameters error:&problem]) fail(problem.localizedDescription);
          }
          previous = current;
          [cleaned put:cleaner ? copyTo(picture, input) : picture];
        }
      }
      [cleaned close];
    }];

    // Two at a time on the Neural Engine, so it has the next frame as soon as it is done with one. The
    // graphics chip runs the same network and takes what it can. Each worker has a model of its own.
    NSLock *turn = [NSLock new];
    __block long taken = 0;
    void (^work)(id (^)(id, long)) = ^(id (^enlarge)(id, long)) {
      for (;;) @autoreleasepool {
        [turn lock];
        id picture = [cleaned take];
        long index = taken;
        if (picture) taken++;
        [turn unlock];
        if (!picture) { [enlarged endAt:index]; return; }
        [enlarged put:enlarge(picture, index) at:index];
      }
    };
    if (model) {
      for (int each = 0; each < 3; each++) [NSThread detachNewThreadWithBlock:^{
        MLModel *own = each == 0 ? model : loadModel(modelFile, canvas, each == 1 ? MLComputeUnitsCPUAndNeuralEngine : MLComputeUnitsCPUAndGPU);
        if (own) work(^(id picture, long index) { return throughNetwork(own, picture, upIn, upOut, output); });
      }];
    } else [NSThread detachNewThreadWithBlock:^{
      work(^(id picture, long index) {
        NSError *problem = nil;
        id large = makeBuffer(upOut);
        VTLowLatencySuperResolutionScalerParameters *parameters = [[VTLowLatencySuperResolutionScalerParameters alloc]
          initWithSourceFrame:asFrame(copyTo(picture, upIn), index) destinationFrame:asFrame(large, index)];
        if (![upscaler processWithParameters:parameters error:&problem]) fail(problem.localizedDescription);
        return large;
      });
    }];

    for (long index = 0; ; index++) {
      @autoreleasepool {
        id large = [enlarged take];
        if (!large) break;
        if (!model) large = copyTo(large, output);
        if (!writeFrame(finish(large, output, sharpen, (uint32_t)index + 2), outW, outH, outChroma)) return 0;
      }
    }
    fflush(stdout);
  }
  return 0;
}
