import {
  type App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

export interface ToolResultLike {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}

export function extractToolPayload<T>(result: ToolResultLike | null | undefined): {
  data: T | null;
  error: string | null;
} {
  if (!result) {
    return { data: null, error: null };
  }
  if (result.isError) {
    const msg =
      result.content?.find((c) => c.type === "text" && c.text)?.text ??
      "Tool returned an error.";
    return { data: null, error: msg };
  }
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { data: result.structuredContent as T, error: null };
  }
  const text = result.content?.find((c) => c.type === "text" && c.text)?.text;
  if (text) {
    try {
      return { data: JSON.parse(text) as T, error: null };
    } catch {
      return { data: null, error: null };
    }
  }
  return { data: null, error: null };
}

export function useMcpWidget<TData, TInput = Record<string, unknown>>(
  appName: string,
  channelName: string,
) {
  const [data, setData] = useState<TData | null>(null);
  const [toolInput, setToolInput] = useState<TInput | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>();
  const [superseded, setSuperseded] = useState(false);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: appName, version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created: App) => {
      created.ontoolinput = (params) => {
        if (params.arguments) {
          setToolInput(params.arguments as TInput);
        }
      };
      created.ontoolresult = (result) => {
        const parsed = extractToolPayload<TData>(result as ToolResultLike);
        if (parsed.error) {
          setToolError(parsed.error);
        } else if (parsed.data !== null) {
          setToolError(null);
          setData(parsed.data);
        }
      };
      created.ontoolcancelled = (params) => {
        setToolError(params.reason ? `Cancelled: ${params.reason}` : "Cancelled");
      };
      created.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...prev, ...ctx }));
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  useEffect(() => {
    if (app) {
      setHostContext(app.getHostContext());
    }
  }, [app, isConnected]);

  useEffect(() => {
    if (hostContext?.theme) {
      applyDocumentTheme(hostContext.theme);
      document.documentElement.setAttribute("data-theme", hostContext.theme);
      document.documentElement.classList.toggle("dark", hostContext.theme === "dark");
    }
    if (hostContext?.styles?.variables) {
      applyHostStyleVariables(hostContext.styles.variables);
    }
    if (hostContext?.styles?.css?.fonts) {
      applyHostFonts(hostContext.styles.css.fonts);
    }
  }, [hostContext]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const seq = Date.now() + Math.random();
    const bc = new BroadcastChannel(channelName);
    bc.onmessage = (event: MessageEvent<{ seq?: number }>) => {
      if (typeof event.data?.seq === "number" && event.data.seq > seq) {
        setSuperseded(true);
      }
    };
    bc.postMessage({ seq });
    return () => bc.close();
  }, [channelName]);

  const safeInsets = hostContext?.safeAreaInsets ?? {
    top: 14,
    right: 14,
    bottom: 14,
    left: 14,
  };

  return {
    app,
    isConnected,
    connectError,
    data,
    setData,
    toolInput,
    toolError,
    setToolError,
    hostContext,
    superseded,
    containerStyle: {
      paddingTop: Math.max(14, safeInsets.top),
      paddingRight: Math.max(14, safeInsets.right),
      paddingBottom: Math.max(14, safeInsets.bottom),
      paddingLeft: Math.max(14, safeInsets.left),
    },
  };
}
