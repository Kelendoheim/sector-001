import { useEffect, useReducer } from "react";
import { ServerMessage } from "@sector-001/core";
import { initialState, reduce } from "./store.js";

/** Connects to the daemon WebSocket with capped exponential backoff. Token (live mode) comes from ?token= or localStorage. */
export function useStream(url?: string) {
  const [state, dispatch] = useReducer(reduce, initialState);
  useEffect(() => {
    let ws: WebSocket | undefined; let timer: ReturnType<typeof setTimeout> | undefined; let tries = 0; let dead = false;
    const base = url ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
    const token = new URLSearchParams(location.search).get("token") ?? localStorage.getItem("sector-token") ?? "";
    const open = () => {
      ws = new WebSocket(token ? `${base}?token=${encodeURIComponent(token)}` : base);
      ws.onopen = () => { tries = 0; dispatch({ type: "connection", connected: true }); };
      ws.onmessage = (e) => {
        const parsed = ServerMessage.safeParse(JSON.parse(String(e.data)));
        if (parsed.success) dispatch(parsed.data);
      };
      ws.onclose = () => {
        dispatch({ type: "connection", connected: false });
        if (!dead) timer = setTimeout(open, Math.min(15000, 500 * 2 ** tries++));
      };
    };
    open();
    return () => { dead = true; clearTimeout(timer); ws?.close(); };
  }, [url]);
  return state;
}
