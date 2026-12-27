// Reads or sets this Mac's speaker volume, for the doorbell chime (dashboard/chime.js). Optional: without
// it the chime uses AppleScript, which can hang on a computer that has been up for weeks.
//   clang -O2 -framework CoreAudio -o ~/homecam/speaker-volume scripts/speaker-volume.c
//   speaker-volume            prints "<0-100> <muted 0|1>"
//   speaker-volume <0-100> <muted 0|1>
#include <CoreAudio/CoreAudio.h>
#include <stdio.h>
#include <stdlib.h>
static AudioObjectPropertyAddress at(AudioObjectPropertySelector s, AudioObjectPropertyScope c, UInt32 e) { AudioObjectPropertyAddress a = { s, c, e }; return a; }
int main(int argc, char **argv) {
  AudioObjectID dev = 0; UInt32 n = sizeof dev;
  AudioObjectPropertyAddress a = at(kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, 0);
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &n, &dev) || !dev) { fprintf(stderr, "no speaker\n"); return 1; }
  Float32 v = -1; UInt32 muted = 0; int found = 0;
  for (UInt32 e = 0; e <= 2; e++) {
    a = at(kAudioDevicePropertyVolumeScalar, kAudioDevicePropertyScopeOutput, e); n = sizeof v;
    Float32 x; if (!AudioObjectHasProperty(dev, &a) || AudioObjectGetPropertyData(dev, &a, 0, NULL, &n, &x)) continue;
    if (x > v) v = x; found = 1;
    if (argc > 2) { Float32 w = atoi(argv[1]) / 100.0f; if (w < 0) w = 0; if (w > 1) w = 1; if (AudioObjectSetPropertyData(dev, &a, 0, NULL, sizeof w, &w)) return 2; v = w; }
  }
  a = at(kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, 0); n = sizeof muted;
  if (AudioObjectHasProperty(dev, &a)) { AudioObjectGetPropertyData(dev, &a, 0, NULL, &n, &muted); if (argc > 2) { muted = atoi(argv[2]) ? 1 : 0; AudioObjectSetPropertyData(dev, &a, 0, NULL, sizeof muted, &muted); } }
  if (!found) { fprintf(stderr, "speaker has no volume control\n"); return 1; }
  printf("%d %u\n", (int)(v * 100 + 0.5f), (unsigned)muted); return 0;
}
