/**
 * Run an input assertion (e.g. `assertSlug`) and turn a failure into an MCP tool
 * error result, so callers get a clear message instead of a write outside the workspace.
 *
 * @returns a tool error result when the check throws, otherwise `null`
 */
export function invalidInput(
  check: () => void
): { content: Array<{ type: "text"; text: string }>; isError: true } | null {
  try {
    check();
    return null;
  } catch (err) {
    return {
      content: [{ type: "text" as const, text: (err as Error).message }],
      isError: true,
    };
  }
}
