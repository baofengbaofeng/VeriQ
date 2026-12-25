import { AttachmentPreviewAction } from "@veriq/ui";
import { PreviewZoom } from "./PreviewZoom";
import { useLayoutEffect, useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { Button } from "../Button";
import "./mind-map.css";

type Topic = { id: number; label: string; children: Topic[] };
type Sheet = { name: string; root: Topic };
type Raw = { title?: string; children?: Record<string, Raw[]> };

export function parseMap(text: string, xml: boolean): Sheet[] {
    let count = 0;
    function node(topic: Raw | Element, depth: number): Topic {
        if (!topic || depth > 48 || ++count > 4000) throw Error("Invalid map");
        const id = count;
        const title = topic instanceof Element ? topic.querySelector(":scope > title")?.textContent : topic.title;
        const children =
            topic instanceof Element
                ? Array.from(topic.querySelectorAll(":scope > children > topics > topic"))
                : Object.values(topic.children ?? {}).flat();
        return {
            id,
            label: typeof title === "string" && title.trim() ? title : "…",
            children: children.map((child) => node(child, depth + 1)),
        };
    }
    if (xml && /<!DOCTYPE|<!ENTITY/i.test(text)) throw Error("Invalid map");
    const sheets: Sheet[] = xml
        ? Array.from(new DOMParser().parseFromString(text, "application/xml").querySelectorAll("sheet"), (sheet) => ({
              name: sheet.querySelector(":scope > title")?.textContent ?? "",
              root: node(sheet.querySelector(":scope > topic") as Element, 0),
          }))
        : JSON.parse(text).map((sheet: { title?: string; rootTopic: Raw }) => ({
              name: typeof sheet.title === "string" ? sheet.title : "",
              root: node(sheet.rootTopic, 0),
          }));
    if (!sheets.length) throw Error("Empty map");
    return sheets;
}

const colors = ["#465fff", "#008c82", "#9260d6", "#cf7017", "#227eb1", "#ca4b81"];
type Edge = { id: string; path: string; color: string };
function Diagram({ root, zh }: { root: Topic; zh: boolean }) {
    const graph = useRef<HTMLDivElement>(null);
    const viewport = useRef<HTMLDivElement>(null);
    const [closed, setClosed] = useState(new Set<number>());
    const [edges, setEdges] = useState<Edge[]>([]);
    const [scale, setScale] = useState<number>();
    const [fit, setFit] = useState(1);
    const zoom = scale ?? fit;
    // Measure actual wrapped labels. The nodes share a positioned ancestor so the paths stay in unscaled coordinates.
    // biome-ignore lint/correctness/useExhaustiveDependencies: Folding an inner branch can move nodes without resizing the outer box.
    useLayoutEffect(() => {
        const map = graph.current,
            area = viewport.current;
        if (!map || !area) return;
        function measure(container: HTMLElement, box: HTMLElement) {
            const links: Edge[] = [];
            const positions = new Map<string, HTMLElement>();
            for (const el of container.querySelectorAll<HTMLElement>("[data-topic]"))
                positions.set(el.dataset.topic ?? "", el);
            for (const [id, el] of positions) {
                const parent = positions.get(el.dataset.parent ?? "");
                if (!parent) continue;
                const right = el.offsetLeft > parent.offsetLeft;
                const x1 = parent.offsetLeft + (right ? parent.offsetWidth : 0);
                const x2 = el.offsetLeft + (right ? 0 : el.offsetWidth);
                const y1 = parent.offsetTop + parent.offsetHeight / 2;
                const y2 = el.offsetTop + el.offsetHeight / 2;
                const mid = (x1 + x2) / 2;
                links.push({
                    id,
                    color: el.style.getPropertyValue("--branch"),
                    path: `M${x1} ${y1} C${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`,
                });
            }
            setEdges(links);
            setFit(
                Math.max(
                    0.55,
                    Math.min(
                        1,
                        (box.clientWidth - 32) / container.offsetWidth,
                        (box.clientHeight - 32) / container.offsetHeight,
                    ),
                ),
            );
        }
        const update = () => measure(map, area);
        update();
        const observer = new ResizeObserver(update);
        observer.observe(map);
        observer.observe(area);
        return () => observer.disconnect();
    }, [closed]);
    // biome-ignore lint/correctness/useExhaustiveDependencies: Center the scroll area after a change of scale.
    useLayoutEffect(() => {
        const el = viewport.current;
        if (!el) return;
        el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
        el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
    }, [zoom]);
    function branch(topic: Topic, parent: number, color: string): React.ReactNode {
        const open = !closed.has(topic.id);
        const attr = {
            "data-topic": topic.id,
            "data-parent": parent,
            style: { "--branch": color } as React.CSSProperties,
        };
        return (
            <div className="vq-map-branch" key={topic.id}>
                {topic.children.length ? (
                    <button
                        type="button"
                        {...attr}
                        aria-expanded={open}
                        onClick={() => {
                            const next = new Set(closed);
                            if (open) next.add(topic.id);
                            else next.delete(topic.id);
                            setClosed(next);
                        }}
                    >
                        {topic.label}
                        {open ? <Minus size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
                    </button>
                ) : (
                    <span {...attr}>{topic.label}</span>
                )}
                {open && topic.children.length > 0 && (
                    <div className="vq-map-children">
                        {topic.children.map((child) => branch(child, topic.id, color))}
                    </div>
                )}
            </div>
        );
    }
    function side(left: boolean) {
        const items = root.children.map((child, index) =>
            index % 2 === Number(left) ? branch(child, root.id, colors[index % colors.length]) : null,
        );
        return (
            <div className="vq-map-children" data-left={left}>
                {items}
            </div>
        );
    }
    return (
        <>
            <AttachmentPreviewAction>
                <PreviewZoom
                    zh={zh}
                    scale={zoom}
                    min={0.4}
                    max={2}
                    zoomOut={() => setScale(Math.max(0.4, zoom - 0.2))}
                    zoomIn={() => setScale(Math.min(2, zoom + 0.2))}
                    reset={() => setScale(undefined)}
                />
            </AttachmentPreviewAction>
            <div className="vq-map-scroll" ref={viewport}>
                <div ref={graph} className="vq-map-graph" style={{ zoom }}>
                    <svg aria-hidden="true" width="100%" height="100%">
                        {edges.map((edge) => (
                            <path
                                data-edge={edge.id}
                                key={edge.id}
                                d={edge.path}
                                stroke={edge.color}
                                strokeWidth="2"
                                fill="none"
                            />
                        ))}
                    </svg>
                    {side(true)}
                    <strong data-topic={root.id}>{root.label}</strong>
                    {side(false)}
                </div>
            </div>
        </>
    );
}
export function MindMap({ sheets, zh }: { sheets: Sheet[]; zh: boolean }) {
    const [index, select] = useState(0);
    return (
        <section className="vq-mindmap" aria-label={zh ? "思维导图" : "Mind map"}>
            {sheets.length > 1 && (
                <AttachmentPreviewAction>
                    <div className="vq-map-tabs">
                        {sheets.map(({ name, root }, i) => (
                            <Button
                                key={root.id}
                                tone={i === index ? "primary" : "ghost"}
                                aria-pressed={i === index}
                                onClick={() => select(i)}
                            >
                                {name || root.label}
                            </Button>
                        ))}
                    </div>
                </AttachmentPreviewAction>
            )}
            <Diagram key={index} root={sheets[index].root} zh={zh} />
        </section>
    );
}
