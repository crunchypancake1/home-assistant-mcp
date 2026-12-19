import { describe, it, expect } from "vitest";
import { NAMESPACES, apiDocs, buildHostApi, core, namespaceIndex, WRITE_MARKER } from "../src/codemode/api";
import { HA_TYPES, SPEC_TYPES } from "../src/codemode/types";
import { stubSession } from "./fakes";

describe("host API manifest", () => {
  it("documents every function with a signature and a description", () => {
    const docs = apiDocs();
    expect(Object.keys(docs)).toEqual(expect.arrayContaining(["core", ...Object.keys(NAMESPACES)]));
    for (const [namespace, group] of Object.entries(docs)) {
      expect(group.summary, namespace).toBeTruthy();
      for (const [name, fn] of Object.entries(group.fns)) {
        expect(fn.signature.startsWith(`${name}(`), `${namespace}.${name}`).toBe(true);
        expect(fn.doc.length, `${namespace}.${name}`).toBeGreaterThan(10);
      }
    }
  });

  it("registers one flat function per documented function and a matching prelude", () => {
    const { fns, prelude } = buildHostApi(stubSession().session, "write");
    for (const name of Object.keys(core.fns)) expect(fns[name]).toBeTypeOf("function");
    for (const [namespace, group] of Object.entries(NAMESPACES)) {
      for (const name of Object.keys(group.fns)) {
        expect(fns[`${namespace}_${name}`], `${namespace}_${name}`).toBeTypeOf("function");
        expect(prelude).toContain(`${name}: (...a) => ha.${namespace}_${name}(...a)`);
      }
      expect(prelude).toContain(`ha.${namespace} = {`);
    }
    expect(() => new Function("ha", prelude)({})).not.toThrow();
  });

  it("lists every namespace in the execute description index", () => {
    const index = namespaceIndex();
    for (const namespace of Object.keys(NAMESPACES)) expect(index).toContain(`ha.${namespace}.`);
  });

  it("marks every write function in the namespace index and no read function", () => {
    const lines = namespaceIndex().split("\n");
    for (const [namespace, group] of Object.entries(NAMESPACES)) {
      const line = lines.find((l) => l.startsWith(`ha.${namespace}.{`))!;
      const listed = line.slice(line.indexOf("{") + 1, line.indexOf("}")).split(", ");
      for (const [name, def] of Object.entries(group.fns)) {
        expect(listed, `${namespace}.${name}`).toContain(def.write ? `${name}${WRITE_MARKER}` : name);
      }
    }
  });

  it("mentions no phone commands in the docs or types", () => {
    for (const text of [JSON.stringify(apiDocs()), namespaceIndex(), SPEC_TYPES, HA_TYPES]) {
      expect(text.toLowerCase()).not.toContain("phone");
    }
  });
});
