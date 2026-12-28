/** @jsxImportSource ../../locale */
"use client";

import { chineseSample, sampleText } from "../../locale/localize";

import { useState } from "react";
import {
  Composer,
  ComposerActions,
  ComposerAttachButton,
  ComposerBar,
  ComposerInput,
  ComposerMenu,
  ComposerPersonItem,
  ComposerSend,
  ComposerToolbar,
  applyMention,
  useMentionMatches,
  type ComposerPerson,
} from "../../assistant/elements/composer";
import { useLocalAttachment } from "./local-attachment";

const PEOPLE: ComposerPerson[] = [
  { name: "Mara", role: "human" },
  { name: "Max", role: "agent" },
  { name: "Aiden", role: "agent" },
  { name: "Ana", role: "human" },
];

export function ComposerMentionsDemo() {
  const [value, setValue] = useState(() => sampleText("Ask @"));
  const attachment = useLocalAttachment();
  const matches = useMentionMatches(value, PEOPLE.map(person=>({...person,name:chineseSample() && person.name==="Max" ? "马克斯" : sampleText(person.name)})));

  function send() {
    if (!value) return;
    attachment.clear();
    setValue("");
  }

  return (
    <div className="flex w-full max-w-lg flex-col">
      <div aria-hidden className="h-44" />
      <Composer>
        <ComposerMenu open={matches.length > 0}>
          {matches.map((person, i) => (
            <ComposerPersonItem
              key={person.name}
              person={person}
              active={i === 0}
              onClick={() => setValue(applyMention(value, person.name))}
            />
          ))}
        </ComposerMenu>
        <ComposerBar>
          {attachment.chip}
          <ComposerInput
            value={value}
            placeholder="Ask anything"
            onChange={(event) => setValue(event.target.value)}
            onSubmit={() => {
              const person = matches[0];
              if (person) setValue(applyMention(value, person.name));
              else send();
            }}
          />
          <ComposerToolbar>
            <ComposerActions>
              <ComposerAttachButton onClick={attachment.add} />
            </ComposerActions>
            <ComposerActions>
              <ComposerSend
                streaming={false}
                idle={value.length === 0}
                disabled={value.length === 0}
                onClick={send}
              />
            </ComposerActions>
          </ComposerToolbar>
        </ComposerBar>
      </Composer>
    </div>
  );
}
