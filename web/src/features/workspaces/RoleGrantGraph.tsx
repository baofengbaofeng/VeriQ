import { Position, ReactFlow, type Edge, type Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";

/**
 * The permission matrix provides the actual operations; the graph only projects the current role's grants and uses
 * fixed node positions, redrawing the relationships when the role changes.
 */
export default function RoleGrantGraph({ role, grants }: { role: string; grants: string[] }) {
    const nodes: Node[] = [
        {
            id: "role",
            position: { x: 180, y: 0 },
            data: { label: role },
            sourcePosition: Position.Bottom,
            type: "input",
        },
        ...grants.map((label, index) => ({
            id: String(index),
            position: { x: (index % 3) * 180, y: 95 + Math.floor(index / 3) * 70 },
            data: { label },
            targetPosition: Position.Top,
            type: "output",
        })),
    ];
    const edges: Edge[] = grants.map((_, index) => ({ id: `grant-${index}`, source: "role", target: String(index) }));
    return (
        <div className="vq-role-grant-graph" aria-hidden="true">
            <ReactFlow
                key={role}
                nodes={nodes}
                edges={edges}
                fitView
                fitViewOptions={{ maxZoom: 1, padding: 0.1 }}
                nodesDraggable={false}
                nodesConnectable={false}
                nodesFocusable={false}
                edgesFocusable={false}
                disableKeyboardA11y
                elementsSelectable={false}
                panOnDrag={false}
                zoomOnScroll={false}
                zoomOnDoubleClick={false}
                zoomOnPinch={false}
                proOptions={{ hideAttribution: true }}
            />
        </div>
    );
}
