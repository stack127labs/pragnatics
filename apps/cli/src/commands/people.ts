// setup-code, user, member and audit.
import { assertDatabaseCurrent } from "@pragnatics/db";
import { args, rest } from "../lib/args.ts";
import { db } from "../lib/db.ts";
import * as people from "../people.ts";

export const peopleCommands: Record<string, () => Promise<void>> = {
  /** The one-time code for making the first admin. */
  async "setup-code"() {
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      await people.showSetupCode(conn);
    } finally {
      await conn.close();
    }
  },

  async user() {
    const action = rest.shift() ?? "list";
    const v = args({
      email: { type: "string" },
      off: { type: "boolean" },
      "password-env": { type: "string" },
    });
    const conn = db();
    try {
      await people.user(conn, action, v);
    } finally {
      await conn.close();
    }
  },

  async member() {
    const action = rest.shift() ?? "list";
    const v = args({
      project: { type: "string" },
      email: { type: "string" },
      role: { type: "string" },
      name: { type: "string" },
      "password-env": { type: "string" },
    });
    const conn = db();
    try {
      await people.member(conn, action, v);
    } finally {
      await conn.close();
    }
  },

  async audit() {
    const v = args({ limit: { type: "string" } });
    const conn = db();
    try {
      await people.audit(conn, v);
    } finally {
      await conn.close();
    }
  },
};
