/**
 * 轻量 hash 路由（不引 react-router）：解析 location.hash 为 {path, query}。
 * 路由表：#/、#/login、#/graph、#/work、#/requirements、#/planning、#/governance、#/keys。
 */
import { useEffect, useState } from 'react';

export interface HashRoute {
  path: string;
  query: URLSearchParams;
}

function parseHash(): HashRoute {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  const idx = raw.indexOf('?');
  const path = (idx >= 0 ? raw.slice(0, idx) : raw) || '/';
  const query = new URLSearchParams(idx >= 0 ? raw.slice(idx + 1) : '');
  return { path, query };
}

export function useHashRoute(): HashRoute {
  const [route, setRoute] = useState<HashRoute>(parseHash);
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    // React may preserve a suspended route offscreen while pausing its effects. Re-read the
    // current hash on activation so changes made while the listener was detached are not lost.
    onChange();
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

/** 编程式跳转（形如 '/requirements'，自动补 #） */
export function navigate(path: string): void {
  window.location.hash = path.startsWith('#') ? path : `#${path}`;
}
