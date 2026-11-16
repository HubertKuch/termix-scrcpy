export function LogPanel({ logs, open }: { logs: string[]; open: boolean }) {
  if (logs.length === 0) return null;
  return (
    <details open={open} className="rounded border border-border px-2 py-1 text-xs">
      <summary className="cursor-pointer text-muted-foreground">Scrcpy logs ({logs.length})</summary>
      <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap font-mono text-[11px]">
        {logs.join("\n")}
      </pre>
    </details>
  );
}
