/** @jsxImportSource ../../locale */
"use client";

import { sampleText } from "../../locale/localize";

import { useState } from "react";
import {
  Composer,
  ComposerActions,
  ComposerAttachButton,
  ComposerBar,
  ComposerInput,
  ComposerSend,
  ComposerToolbar,
  ComposerVoice,
  ComposerVoiceButton,
} from "../../assistant/elements/composer";
import { useElapsed, useStoryPhases } from "../hooks/use-demo";

const PHASES = [1400, 3600, 1600, 3000, 0] as const;
const TRANSCRIPT = "Add a regression test for draft restore";

export function ComposerVoiceDemo() {
  const { phase, running, takeOver } = useStoryPhases(PHASES);
  const [value, setValue] = useState("");
  const [manual, setManual] = useState(false);
  const recording = manual || (running && phase === 1);
  const elapsedTenths = useElapsed(recording);
  const transcribing = running && phase === 2;
  const active = recording || transcribing;
  const toggleRecording = () => {
    takeOver();
    setManual(!active);
    if (active)
      setValue((draft) =>
        [draft, sampleText(TRANSCRIPT)].filter(Boolean).join(" "),
      );
  };

  const [syncedPhase, setSyncedPhase] = useState(phase);

  if (syncedPhase !== phase) {
    setSyncedPhase(phase);
    if (phase >= 3) setValue(sampleText(TRANSCRIPT));
  }

  return (
    <Composer>
      <ComposerBar>
        {active ? (
          <ComposerVoice
            recording={recording}
            seconds={Math.floor(elapsedTenths / 10)}
          />
        ) : (
          <ComposerInput
            value={value}
            placeholder="Ask anything"
            onChange={(event) => {
              takeOver();
              setValue(event.target.value);
            }}
            onSubmit={() => setValue("")}
          />
        )}
        <ComposerToolbar>
          <ComposerActions>
            <ComposerAttachButton />
          </ComposerActions>
          <ComposerActions>
            <ComposerVoiceButton active={active} onClick={toggleRecording} />
            <ComposerSend
              streaming={false}
              idle={value.length === 0}
              onClick={() => setValue("")}
            />
          </ComposerActions>
        </ComposerToolbar>
      </ComposerBar>
    </Composer>
  );
}
