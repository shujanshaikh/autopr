let hasToken = false;
let waiting: Promise<void> | undefined;

export function holdSocketFor(token: Promise<string | undefined>) {
  if (hasToken) return token;
  const answered = token.then(async (value) => {
    await new Promise((resolve) => setTimeout(resolve));
    hasToken ||= Boolean(value);
    if (waiting === answered) waiting = undefined;
  });
  waiting = answered;
  return token;
}

export class SignedInSocket extends WebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    this.addEventListener("open", (event) => {
      if (!waiting) return;
      event.stopImmediatePropagation();
      void this.openOnceAnswered(event);
    });
  }

  private async openOnceAnswered(event: Event) {
    while (waiting) await waiting;
    if (this.readyState === WebSocket.OPEN) this.onopen?.(event);
  }
}
