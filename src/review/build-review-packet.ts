import { buildReviewPacket, writeReviewPacket } from "./context-builder.ts";

const rootDir = process.cwd();
const outputPath = readArg("--out") ?? ".agent/review/latest.md";
const maxCharsArg = readArg("--max-chars");
const maxChars = maxCharsArg ? Number(maxCharsArg) : undefined;
const includeRuntimeEvidence = !process.argv.includes("--no-runtime");

const packet = await buildReviewPacket({
  rootDir,
  outputPath,
  maxChars,
  includeRuntimeEvidence,
});
const writtenPath = await writeReviewPacket(packet, outputPath);

console.log(writtenPath);

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}
