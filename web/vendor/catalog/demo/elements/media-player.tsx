/** @jsxImportSource ../../locale */
import asset526 from "../../assets/c-major-arpeggio.mp3";
import asset487 from "../../assets/c-major-arpeggio.mp4";
"use client";

import {
  AudioPlayer,
  VideoPlayer,
} from "../../assistant/elements/media-player";

export function AudioPlayerDemo() {
  return (
    <AudioPlayer
      src={asset526}
      title="C major arpeggio"
      durationMs={5000}
    />
  );
}

export function VideoPlayerDemo() {
  return (
    <VideoPlayer
      src={asset487}
      title="C major arpeggio, waveform"
      durationMs={5000}
      className="max-w-sm"
    />
  );
}
