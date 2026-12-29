// What the screen, and later the command line, show about the converters: which of them work on this machine,
// which file types each one takes by default, and the outside programs that were found.
import type { ConvertersResponse } from "../app/contract/library.ts";
import { externalTools } from "./external.ts";
import { CONVERTERS } from "./index.ts";
import type { Availability } from "./types.ts";

const found = (answer: Availability) => ({
  version: answer.ok ? answer.version : null,
  reason: answer.ok ? null : answer.reason,
});

export async function describeConverters(): Promise<ConvertersResponse> {
  const tools = externalTools();
  const answers = await Promise.all(
    CONVERTERS.map(async (converter) => {
      // A converter that runs an outside program is named after it, so it takes that program's answer, and the
      // program is asked only once.
      const tool = converter.external ? (await tools).find((candidate) => candidate.id === converter.id) : undefined;
      return tool ? tool.availability : converter.available();
    }),
  );
  // The default of a type is the first converter that is built in and works, as `pickConverter` picks it.
  const builtIn = CONVERTERS.filter((converter, i) => !converter.external && answers[i]!.ok);
  return {
    converters: CONVERTERS.map((converter, i) => ({
      id: converter.id,
      label: converter.label,
      types: [...converter.types],
      external: converter.external,
      defaultFor: converter.types.filter((type) => builtIn.find((other) => other.types.includes(type)) === converter),
      available: answers[i]!.ok,
      ...found(answers[i]!),
    })),
    tools: (await tools).map(({ id, availability }) => ({
      name: id,
      installed: availability.ok,
      ...found(availability),
    })),
  };
}
