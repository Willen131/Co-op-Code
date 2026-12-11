import { getElementContext } from "react-grab/primitives";

import { installPasskeyBridge } from "./PasskeyBridge.ts";

export interface PageWorldHost {
  /** Absent when this guest has no passkey bridge. */
  readonly invokePasskey?: Parameters<typeof installPasskeyBridge>[0];
}

/**
 * Runs in the page's own JavaScript world: React's fibers and `navigator.credentials` cannot be
 * reached from an isolated preload. Everything it returns is page-controlled data.
 */
export function installPageWorld(host: PageWorldHost) {
  if (host.invokePasskey) installPasskeyBridge(host.invokePasskey);
  return {
    elementContext: async (element: Element) => {
      const context = await getElementContext(element);
      return {
        selector: context.selector,
        htmlPreview: context.htmlPreview,
        componentName: context.componentName,
        styles: context.styles,
        // Fibers and elements cannot cross back to the preload, so only plain fields are passed.
        stack: context.stack?.map((frame) => ({
          functionName: frame.functionName,
          fileName: frame.fileName,
          lineNumber: frame.lineNumber,
          columnNumber: frame.columnNumber,
        })),
      };
    },
  };
}
