/**
 * What a tool IS.
 *
 * One object carries the MCP-facing definition and the implementation, so a
 * tool is defined once, in one file, and the registry is the only list. The
 * previous shape spread each tool across an import, a `TOOLS` array and a
 * separate `RUNNERS` map — four edits to add one tool, and forgetting the
 * third failed silently: the tool listed but would not dispatch.
 */
/** Narrow a tool's declaration site without widening its return type. */
export function defineTool(tool) {
    return tool;
}
