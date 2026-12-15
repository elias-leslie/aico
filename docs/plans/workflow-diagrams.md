# Visual workflow review and editing

Use the SeeYouSunday Church Finder and Church Partner originals in /mnt/data as visual references. Use the two current editable drafts for content. They drop the song and add permissions, optional updates and withdrawal. Keep existing workflows, collaboration, notes, source, AI review and version checks intact. No live data edits.

One draft, two views. Default to Diagram on desktop, Steps on mobile, with a visible switch. Offer a simple way to walk through a path, choose an answer, go back or restart. Handle loops, exits and reconvergence. Show details and edit the selected step without losing the diagram. Keep forms approachable by touch and keyboard.

## Interface between the two implementations

- Neon owns new WorkflowDiagram* files in packages/web-frontend/components/projects. Named export WorkflowDiagram. Props are steps: WorkflowStep[], selected: number | null, onSelect: (index: number) => void, onChange?: (steps: WorkflowStep[]) => void, path?: number[]. Indices and path are zero-based. Stored branch.to stays one-based. Layout is automatic unless a step has position?: { x: number, y: number } in diagram pixels. No onChange means read-only. Drag and reconnect only while editing. Support pan, zoom, fit and reset layout. Test realistic branching, loops and label readability.
- Astra owns the surrounding UI including steps, selected step editor, walk-through, view toggling and save flow. Extend WorkflowStep and server validation for optional finite position, preserving automatic layout when omitted. Reuse existing step and branch editing logic. Test state preservation, shape validation, routing, permissions and legacy workflows. Keep diagram off the critical path for phone Steps.
- Root integrates and verifies both. Use isolated synthetic workflows for interaction checks. Leave the roadmap line for the root to remove with the integrated change.
