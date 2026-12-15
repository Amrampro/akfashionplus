import { useEffect, useState } from "react";
import { get } from "../services/api";

export function useAdminData<T>(
  path: string,
  version = 0,
): { data?: T; error?: string } {
  const [result, setResult] = useState<{
    path: string;
    version: number;
    data?: T;
    error?: string;
  }>();
  useEffect(() => {
    if (!path) return;
    let current = true;
    get<T>(path)
      .then((data) => {
        if (current) setResult({ path, version, data });
      })
      .catch((error) => {
        if (current) setResult({ path, version, error: error.message });
      });
    return () => {
      current = false;
    };
  }, [path, version]);
  return result?.path === path && result.version === version ? result : {};
}
