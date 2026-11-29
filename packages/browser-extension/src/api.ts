// This layer: the one place chrome.* APIs enter the extension. Everything else
// — background orchestration, popup state — talks to this narrow injected
// surface, so tests swap the whole browser for a fake object. Only the thin
// `chromeApiOf` adapter knows the real `chrome` global's shape.

export interface ActiveTab {
  readonly id?: number;
  readonly title?: string;
  readonly url?: string;
}

export interface ExtensionApi {
  sendNativeMessage(host: string, message: unknown): Promise<unknown>;
  /**
   * Injects a bundled file into the tab's ISOLATED world and resolves to the
   * file's completion value (serialize.js ends with an assignment, so this is
   * the serialized page object). Rejects on unscriptable pages.
   */
  executeScript(tabId: number, file: string): Promise<unknown>;
  containsPermissions(query: { readonly origins: readonly string[] }): Promise<boolean>;
  requestPermissions(query: { readonly origins: readonly string[] }): Promise<boolean>;
  storageGet(key: string): Promise<Record<string, unknown>>;
  storageSet(items: Record<string, unknown>): Promise<void>;
  queryActiveTab(): Promise<readonly ActiveTab[]>;
  sendRuntimeMessage(message: unknown): Promise<unknown>;
  /** Registers the async request handler; replies flow back through sendResponse. */
  onRuntimeMessage(handler: (message: unknown) => Promise<unknown>): void;
}

/** The slice of the `chrome` global the extension actually uses — typed so a fake is a plain object. */
export interface ChromeLike {
  readonly runtime: {
    sendNativeMessage(host: string, message: unknown): Promise<unknown>;
    sendMessage(message: unknown): Promise<unknown>;
    readonly onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: unknown,
          sendResponse: (reply: unknown) => void,
        ) => unknown,
      ): void;
    };
  };
  readonly scripting: {
    executeScript(injection: {
      readonly target: { readonly tabId: number };
      readonly files: readonly string[];
      readonly world?: string;
    }): Promise<readonly { readonly result?: unknown }[]>;
  };
  readonly permissions: {
    request(query: { readonly origins: readonly string[] }): Promise<boolean>;
    contains(query: { readonly origins: readonly string[] }): Promise<boolean>;
  };
  readonly storage: {
    readonly local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  readonly tabs: {
    query(query: {
      readonly active: boolean;
      readonly currentWindow: boolean;
    }): Promise<readonly ActiveTab[]>;
  };
}

export const chromeApiOf = (chrome: ChromeLike): ExtensionApi => ({
  sendNativeMessage: (host, message) => chrome.runtime.sendNativeMessage(host, message),
  executeScript: async (tabId, file) => {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      files: [file],
      world: "ISOLATED",
    });
    return results[0]?.result;
  },
  containsPermissions: (query) => chrome.permissions.contains(query),
  requestPermissions: (query) => chrome.permissions.request(query),
  storageGet: (key) => chrome.storage.local.get(key),
  storageSet: (items) => chrome.storage.local.set(items),
  queryActiveTab: () => chrome.tabs.query({ active: true, currentWindow: true }),
  sendRuntimeMessage: (message) => chrome.runtime.sendMessage(message),
  onRuntimeMessage: (handler) => {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      void handler(message).then(sendResponse);
      return true;
    });
  },
});
