// Per-app process taps adapted from minSolo (MIT), b63832c20eb6a88806715079fecee409902f2f81.
// Audio read by these taps is discarded; no audio is recorded or retained.
#import <AppKit/AppKit.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <unistd.h>

typedef pid_t (*ResponsibleFn)(pid_t);
typedef struct {
    AudioObjectID tap;
    AudioObjectID aggregate;
    AudioDeviceIOProcID proc;
} WRMute;

static AudioObjectPropertyAddress address(AudioObjectPropertySelector selector) {
    return (AudioObjectPropertyAddress){selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
}

static BOOL supportsProcessTaps(void) {
    NSOperatingSystemVersion minimum = {14, 2, 0};
    return [[NSProcessInfo processInfo] isOperatingSystemAtLeastVersion:minimum];
}

static BOOL scalar(AudioObjectID object, AudioObjectPropertySelector selector, void *value, UInt32 size) {
    AudioObjectPropertyAddress prop = address(selector);
    return AudioObjectGetPropertyData(object, &prop, 0, NULL, &size, value) == noErr;
}

static NSArray<NSNumber *> *audioObjects(void) {
    AudioObjectPropertyAddress prop = address(kAudioHardwarePropertyProcessObjectList);
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &prop, 0, NULL, &size) != noErr || !size) return @[];
    AudioObjectID *values = malloc(size);
    if (!values) return @[];
    NSMutableArray<NSNumber *> *result = [NSMutableArray array];
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &prop, 0, NULL, &size, values) == noErr) {
        for (NSUInteger i = 0; i < size / sizeof(AudioObjectID); i++) [result addObject:@(values[i])];
    }
    free(values);
    return result;
}

static NSRunningApplication *owner(pid_t pid) {
    static ResponsibleFn responsible;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ responsible = (ResponsibleFn)dlsym(RTLD_DEFAULT, "responsibility_get_pid_responsible_for_pid"); });
    pid_t parent = responsible ? responsible(pid) : pid;
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:parent > 0 ? parent : pid];
    if (!app.bundleIdentifier) app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    if (!app.bundleIdentifier || app.activationPolicy == NSApplicationActivationPolicyProhibited) return nil;
    if (app.processIdentifier == getpid() || [app.bundleIdentifier hasPrefix:@"com.karem.whatrust"]) return nil;
    return app;
}

// JSON contains only an owning app's PID and bundle ID, never audio content.
char *wr_audio_mute_candidates(void) {
    @autoreleasepool {
        if (supportsProcessTaps()) {
            NSMutableDictionary<NSString *, NSDictionary *> *apps = [NSMutableDictionary dictionary];
            for (NSNumber *number in audioObjects()) {
                AudioObjectID object = number.unsignedIntValue;
                UInt32 running = 0;
                pid_t pid = 0;
                if (!scalar(object, kAudioProcessPropertyIsRunningOutput, &running, sizeof(running)) || !running ||
                    !scalar(object, kAudioProcessPropertyPID, &pid, sizeof(pid)) || pid <= 0) continue;
                NSRunningApplication *app = owner(pid);
                if (!app) continue;
                NSString *key = [NSString stringWithFormat:@"%d:%@", app.processIdentifier, app.bundleIdentifier];
                apps[key] = @{@"pid": @(app.processIdentifier), @"bundle": app.bundleIdentifier};
            }
            NSData *data = [NSJSONSerialization dataWithJSONObject:apps.allValues options:0 error:nil];
            NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            return strdup(json.UTF8String ?: "[]");
        }
        return strdup("[]");
    }
}

void wr_audio_mute_destroy(void *opaque) {
    if (!opaque) return;
    WRMute *mute = opaque;
    if (mute->proc && mute->aggregate) {
        AudioDeviceStop(mute->aggregate, mute->proc);
        AudioDeviceDestroyIOProcID(mute->aggregate, mute->proc);
    }
    if (mute->aggregate) AudioHardwareDestroyAggregateDevice(mute->aggregate);
    if (mute->tap) AudioHardwareDestroyProcessTap(mute->tap);
    free(mute);
}

void *wr_audio_mute_create(pid_t expectedPID, const char *expectedBundle) {
    @autoreleasepool {
        if (supportsProcessTaps()) {
            NSString *bundle = expectedBundle ? [NSString stringWithUTF8String:expectedBundle] : nil;
            if (!bundle || expectedPID <= 0) return NULL;
            NSMutableArray<NSNumber *> *objects = [NSMutableArray array];
            BOOL playing = NO;
            for (NSNumber *number in audioObjects()) {
                AudioObjectID object = number.unsignedIntValue;
                pid_t pid = 0;
                if (!scalar(object, kAudioProcessPropertyPID, &pid, sizeof(pid)) || pid <= 0) continue;
                NSRunningApplication *app = owner(pid);
                if (app.processIdentifier != expectedPID || ![app.bundleIdentifier isEqualToString:bundle]) continue;
                [objects addObject:number];
                UInt32 running = 0;
                if (scalar(object, kAudioProcessPropertyIsRunningOutput, &running, sizeof(running)) && running) playing = YES;
            }
            if (!playing || objects.count == 0) return NULL;
            WRMute *mute = calloc(1, sizeof(*mute));
            if (!mute) return NULL;
            NSUUID *uuid = [NSUUID UUID];
            Class tapClass = NSClassFromString(@"CATapDescription");
            if (!tapClass) { free(mute); return NULL; }
            CATapDescription *tap = [[tapClass alloc] initStereoMixdownOfProcesses:objects];
            tap.UUID = uuid;
            tap.name = @"whatRust temporary media mute";
            tap.privateTap = YES;
            // The OS documents this mode as muting only while the tap is read.
            // If the reader stops unexpectedly, audio should not remain muted.
            tap.muteBehavior = CATapMutedWhenTapped;
            do {
              if (AudioHardwareCreateProcessTap(tap, &mute->tap) != noErr) break;
              AudioObjectID output = 0;
              if (!scalar(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice, &output, sizeof(output))) break;
              CFStringRef uid = NULL;
              if (!scalar(output, kAudioDevicePropertyDeviceUID, &uid, sizeof(uid)) || !uid) break;
              NSString *outputUID = CFBridgingRelease(uid);
              NSDictionary *description = @{
                @kAudioAggregateDeviceNameKey: @"whatRust temporary media mute",
                @kAudioAggregateDeviceUIDKey: [@"whatrust-media-mute-" stringByAppendingString:uuid.UUIDString],
                @kAudioAggregateDeviceMainSubDeviceKey: outputUID,
                @kAudioAggregateDeviceIsPrivateKey: @YES,
                @kAudioAggregateDeviceIsStackedKey: @NO,
                @kAudioAggregateDeviceTapAutoStartKey: @YES,
                @kAudioAggregateDeviceSubDeviceListKey: @[@{@kAudioSubDeviceUIDKey: outputUID}],
                @kAudioAggregateDeviceTapListKey: @[@{@kAudioSubTapDriftCompensationKey: @YES, @kAudioSubTapUIDKey: uuid.UUIDString}],
              };
              if (AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)description, &mute->aggregate) != noErr) break;
              dispatch_queue_t queue = dispatch_queue_create("com.karem.whatrust.media-mute", DISPATCH_QUEUE_SERIAL);
              if (AudioDeviceCreateIOProcIDWithBlock(&mute->proc, mute->aggregate, queue, ^(const AudioTimeStamp *a, const AudioBufferList *b, const AudioTimeStamp *c, AudioBufferList *d, const AudioTimeStamp *e) {
                  (void)a; (void)b; (void)c; (void)d; (void)e;
              }) != noErr || AudioDeviceStart(mute->aggregate, mute->proc) != noErr) break;
              return mute;
            } while (0);
            wr_audio_mute_destroy(mute);
        }
        return NULL;
    }
}
