// A throwaway project folder with made-up secret files. Every value here is fake.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const FAKE = "FAKE-not-a-real-secret";

export const FILES = {
  ".env": `API_KEY=${FAKE}\nDB_PASSWORD=${FAKE}\n`,
  ".env.local": `API_KEY=${FAKE}\n`,
  ".env.example": "API_KEY=\nDB_PASSWORD=\n",
  "config/prod.env": `API_KEY=${FAKE}\n`,
  "certs/server.pem": `${FAKE}\n`,
  "certs/server.key": `${FAKE}\n`,
  "src/app.js": "const key = process.env.API_KEY;\n",
  "README.md": "Copy .env.example to .env\n",
  ".gitignore": "node_modules/\n",
};

export function makeProject(files = FILES) {
  const dir = mkdtempSync(join(tmpdir(), "sg-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
