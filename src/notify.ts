const escape = (text: string) =>
  text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\r', ' ').replaceAll('\n', ' ');

export function appleScriptString(text: string) {
  return `"${escape(text)}"`;
}

/**
 * A desktop notification through osascript. The call is detached and its
 * failure is swallowed: a missing notifier must not break enforcement.
 */
export async function notify(title: string, message: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const script = `display notification ${appleScriptString(message)} with title ${appleScriptString(title)}`;
  try {
    const child = Bun.spawn(['osascript', '-e', script], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const timer = setTimeout(() => child.kill(), 5000);
    timer.unref?.();
    const code = await child.exited;
    clearTimeout(timer);
    return code === 0;
  } catch {
    return false;
  }
}
