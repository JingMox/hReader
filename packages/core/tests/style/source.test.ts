// This layer: `readStyleSource`'s "original text vs serialized output" distinction and the
// built-in theme's round-trip consistency.

import { describe, expect, it } from "vitest";

import { BUILTIN_STYLES } from "../../src/style/presets";
import { readStyleSource } from "../../src/style/source";
import { parseStyleText } from "../../src/style/spec";
import { builtinSeed, PROJECT_STYLE, STYLE_YAML, styleEnv, USER_STYLE } from "./harness";

describe("readStyleSource · text source", () => {
  it("should return the project file verbatim with origin file", async () => {
    const raw = STYLE_YAML("atelier-editorial", "项目级");
    const env = styleEnv({ ...builtinSeed(), [PROJECT_STYLE]: raw });

    const source = await readStyleSource("atelier-editorial", env.deps);

    expect(source.origin).toBe("file");
    expect(source.yaml).toBe(raw);
  });

  it("should return the user file verbatim when no project file claims the id", async () => {
    const raw = STYLE_YAML("quiet-clerk", "用户级");
    const env = styleEnv({ ...builtinSeed(), [USER_STYLE("quiet-clerk")]: raw });

    const source = await readStyleSource("quiet-clerk", env.deps);

    expect(source.origin).toBe("file");
    expect(source.yaml).toBe(raw);
  });

  it("should serialize every builtin preset into YAML that the parser reads back unchanged", async () => {
    const env = styleEnv(builtinSeed());

    for (const preset of BUILTIN_STYLES) {
      const source = await readStyleSource(preset.id, env.deps);

      expect(source.origin).toBe("generated");
      // YAML the kernel itself cannot read back should never reach the host: round-trip
      // consistency is the acceptance condition for this output.
      expect(parseStyleText(source.yaml, `${preset.id}.yaml`)).toEqual(preset);
    }
  });
});
