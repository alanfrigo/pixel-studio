import { loadConfig } from "@/server/config";
import { pythonInfo } from "@/server/python/bridge";

const info = await pythonInfo(loadConfig().python);
if (!info.ok) throw new Error(JSON.stringify(info.error));
console.log(`Python ${info.python} · Pillow ${info.pillow}`);
