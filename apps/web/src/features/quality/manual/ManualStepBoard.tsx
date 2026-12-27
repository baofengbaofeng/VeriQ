import {
    DndContext,
    PointerSensor,
    pointerWithin,
    useDraggable,
    useDroppable,
    useSensor,
    useSensors,
} from "@dnd-kit/core";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useRef } from "react";
import { Field, Textarea } from "../../../components";
import { IconButton } from "../../../components/Button";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";

const maxSteps = 100;

export function ManualStepBoard({
    formId,
    steps,
    disabled,
    invalid,
    clearError,
    onChange,
}: {
    formId: string;
    steps: string[];
    disabled: boolean;
    invalid: Set<string>;
    clearError: (name: string) => void;
    onChange: (steps: string[]) => void;
}) {
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
    const addedStep = useRef<string>();

    function move(step: string, target: string) {
        const index = steps.indexOf(target);
        if (step === target || index < 0 || !steps.includes(step)) return;
        const next = steps.filter((item) => item !== step);
        next.splice(index, 0, step);
        onChange(next);
    }

    function remove(index: number) {
        const next = steps.filter((_, position) => position !== index);
        const adjacent = next[index] ?? next[index - 1];
        const target = adjacent ? `${formId}-${adjacent}-instruction` : `${formId}-step-actions`;
        document.getElementById(target)?.focus();
        onChange(next);
    }

    return (
        <section className="vq-manual-steps" aria-label={tx("Test steps")}>
            <div className="vq-manual-step-heading">
                <h3>{tx("Test steps")}</h3>
                <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                        <IconButton
                            id={`${formId}-step-actions`}
                            tone="ghost"
                            aria-label={tx("Step actions")}
                            tooltip={tx("Step actions")}
                            disabled={disabled}
                        >
                            <svg aria-hidden="true" width="16" height="16">
                                <use href={`${icons}#horizontal-dots`} />
                            </svg>
                        </IconButton>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Content
                        className="vq-dropdown"
                        align="end"
                        sideOffset={4}
                        onCloseAutoFocus={(event) => {
                            if (!addedStep.current) return;
                            const input = document.getElementById(`${formId}-${addedStep.current}-instruction`);
                            addedStep.current = undefined;
                            if (!input) return;
                            event.preventDefault();
                            input.focus();
                        }}
                    >
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            disabled={steps.length >= maxSteps}
                            onSelect={() => {
                                const step = crypto.randomUUID();
                                addedStep.current = step;
                                onChange([...steps, step]);
                            }}
                        >
                            {tx("Add step")}
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            disabled={steps.length === 0}
                            onSelect={() => onChange([])}
                        >
                            {tx("Clear all steps")}
                        </DropdownMenu.Item>
                    </DropdownMenu.Content>
                </DropdownMenu.Root>
            </div>
            <div className="vq-manual-steps vq-manual-board">
                {!steps.length && (
                    <span role="status" className="vq-field-hint">
                        {tx("Add at least one step before assigning this test.")}
                    </span>
                )}
                <DndContext
                    sensors={sensors}
                    collisionDetection={pointerWithin}
                    accessibility={{
                        screenReaderInstructions: { draggable: tx("Drag or use the arrow keys to move this step") },
                        announcements: {
                            onDragStart: ({ active }) =>
                                tx("Moving step {{number}}", { number: steps.indexOf(String(active.id)) + 1 }),
                            onDragOver: ({ over }) =>
                                over
                                    ? tx("Over step {{number}}", { number: steps.indexOf(String(over.id)) + 1 })
                                    : tx("Outside the list"),
                            onDragEnd: ({ over }) => tx(over ? "Reordering finished" : "Reordering cancelled"),
                            onDragCancel: () => tx("Reordering cancelled"),
                        },
                    }}
                    onDragEnd={({ active, over }) => {
                        if (over) move(String(active.id), String(over.id));
                    }}
                >
                    {steps.map((step, index) => (
                        <ManualStepEditor
                            key={step}
                            formId={formId}
                            id={step}
                            number={index + 1}
                            disabled={disabled}
                            invalid={invalid}
                            clearError={clearError}
                            remove={() => remove(index)}
                            move={(offset) => {
                                const target = steps[index + offset];
                                if (target) move(step, target);
                            }}
                        />
                    ))}
                </DndContext>
            </div>
        </section>
    );
}

function ManualStepEditor({
    formId,
    id,
    number,
    disabled,
    invalid,
    clearError,
    remove,
    move,
}: {
    formId: string;
    id: string;
    number: number;
    disabled: boolean;
    invalid: Set<string>;
    clearError: (name: string) => void;
    remove: () => void;
    move: (offset: number) => void;
}) {
    const drag = useDraggable({ id, disabled });
    const drop = useDroppable({ id, disabled });
    const step = tx("Step {{number}}", { number });
    const removeLabel = tx("Remove step {{number}}", { number });
    return (
        <section
            className="vq-manual-step"
            aria-label={step}
            data-drop-target={drop.isOver && !drag.isDragging ? true : undefined}
            data-dragging={drag.isDragging || undefined}
            ref={drop.setNodeRef}
            style={drag.transform ? { transform: `translate3d(0, ${drag.transform.y}px, 0)` } : undefined}
        >
            <div className="vq-manual-step-heading">
                <div className="vq-manual-step-actions">
                    <IconButton
                        ref={drag.setNodeRef}
                        {...drag.listeners}
                        aria-describedby={drag.attributes["aria-describedby"]}
                        tone="ghost"
                        className="vq-manual-step-grip"
                        aria-label={tx("Move step {{number}}", { number })}
                        tooltip={tx("Drag or use the arrow keys to move this step")}
                        disabled={disabled}
                        onKeyDown={(event) => {
                            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                            event.preventDefault();
                            move(event.key === "ArrowUp" ? -1 : 1);
                            const handle = event.currentTarget;
                            requestAnimationFrame(() => handle.focus());
                        }}
                    >
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                            <circle cx="6" cy="4" r="1" />
                            <circle cx="10" cy="4" r="1" />
                            <circle cx="6" cy="8" r="1" />
                            <circle cx="10" cy="8" r="1" />
                            <circle cx="6" cy="12" r="1" />
                            <circle cx="10" cy="12" r="1" />
                        </svg>
                    </IconButton>
                    <h3>{step}</h3>
                </div>
                <IconButton
                    tone="ghost"
                    className="vq-manual-step-remove"
                    aria-label={removeLabel}
                    tooltip={removeLabel}
                    disabled={disabled}
                    onClick={remove}
                >
                    <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    >
                        <path d="M3 4.5h10m-8 0 .5 8h5l.5-8M6 4.5V3h4v1.5" />
                    </svg>
                </IconButton>
            </div>
            {(["instruction", "expected"] as const).map((field) => {
                const name = `${id}-${field}`;
                return (
                    <Field
                        key={name}
                        label={tx(field === "instruction" ? "Step instruction" : "Step expected result")}
                        htmlFor={`${formId}-${name}`}
                        hint={tx(
                            field === "instruction"
                                ? "Describe the action to perform."
                                : "Describe the expected behavior.",
                        )}
                        invalid={invalid.has(name)}
                        required
                    >
                        <Textarea
                            id={`${formId}-${name}`}
                            name={name}
                            rows={2}
                            maxLength={2000}
                            onFocus={() => clearError(name)}
                            required
                        />
                    </Field>
                );
            })}
        </section>
    );
}
