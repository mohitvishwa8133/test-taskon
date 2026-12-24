// How freely the agent acts in a task, and how fast: shared by the desktop runner and the phone app's.
//
//   ask     every submit, send, delete and upload waits for the user's OK, in a browser they can see
//   normal  the agent does these itself; a step only a person may do (a CAPTCHA, a sign-in, a password) waits for them
//           when the browser is shown, and fails when it is hidden
//   free    the agent never waits for the user: a step only a person may do is left out and reported
//
// At no level does the agent solve a CAPTCHA, type a password or pay: those are never the agent's.
import type { LayerPort } from '@src/agent/ports';
import { PAGE_ACTIONS } from '@src/agent/tools';
import type { ConfirmRequest } from '@src/browser-control';

export type Autonomy = 'ask' | 'normal' | 'free';

export const AUTONOMY_LEVELS: readonly Autonomy[] = ['ask', 'normal', 'free'];

export function autonomyOf(value: unknown): Autonomy {
  return AUTONOMY_LEVELS.includes(value as Autonomy) ? (value as Autonomy) : 'normal';
}

/** What the prompt says of the level, after the note on who is there. */
export function autonomyNote(level: Autonomy, attended: boolean): string {
  if (level === 'ask' && attended) {
    return '\n\nThe user approves each submit, send, delete and upload before it happens: such an action waits for their answer, and they may decline it. When they decline, do not try the same thing another way: go on with the rest of the task, or finish and say what was not done.';
  }
  if (level === 'free') {
    return '\n\nThe user has asked not to be interrupted in this task: do every step you are able to yourself, and do not stop to ask. A step that only a person may do is left out; say so in the summary.';
  }
  return '';
}

/** The card's question for an action that waits for the user's OK. */
export function approvalMessage(request: ConfirmRequest): string {
  const kind: Record<string, string> = {
    submit: 'submit or send this',
    delete: 'delete this',
    upload: 'upload a file',
    grant: 'give a site access',
    script: 'run a script on the page',
    action: 'do this',
  };
  const where = request.site ? ` on ${request.site}` : '';
  const to = request.destinationHost ? ` (it goes to ${request.destinationHost})` : '';
  return `The agent wants to ${kind[request.category] ?? 'do this'}${where}: ${request.action} ${request.target}${to}. Allow it?`;
}

/**
 * The layer, with a pause before each action on a page (a click, typing, a key, a scroll, going to an address). The
 * pause is the same every time: it slows the agent down, gives pages time to settle and is lighter on the site. It
 * does not imitate a person, and it does not hide that an agent is at work.
 */
export function paced(port: LayerPort, seconds: number): LayerPort {
  const ms = Math.round(Math.min(60, Math.max(0, seconds || 0)) * 1000);
  if (!ms) return port;
  return {
    ...port,
    call: async (tool, args, signal) => {
      if (PAGE_ACTIONS.has(tool)) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, ms);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
      return port.call(tool, args, signal);
    },
  };
}
