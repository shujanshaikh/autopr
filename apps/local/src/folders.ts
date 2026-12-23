import { resolve } from "node:path";

const IGNORES_CASE = process.platform === "win32" || process.platform === "darwin";

const plain = (path: string) => IGNORES_CASE ? resolve(path).toLowerCase() : resolve(path);

export const sameFolder = (left: string, right: string) => plain(left) === plain(right);
