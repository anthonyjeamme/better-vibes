import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";

/**
 * Listen to what is addressed to **this** webview, and nothing else.
 *
 * `emit_to` on the Rust side isn't enough: a plain `listen` subscribes to every
 * target, so it also hears what is sent to the others. Two projects' browsers
 * open at once, and each drew the tabs of the last one that moved.
 */
export function listenHere<T>(event: string, heard: EventCallback<T>): Promise<UnlistenFn> {
  return listen<T>(event, heard, { target: getCurrentWebview().label });
}
