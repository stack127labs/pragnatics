// What every add form shares: its props, the check and connect calls, the error's message, the footer and the connector's name field.

import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import {
  api,
  type ConnectorAddBody,
  type ConnectorAdded,
  type ConnectorCheckBody,
  type ConnectorType,
  type Project,
} from "../../../lib/api.ts";
import { connectorNameError, isNameRefusal, suggestedName } from "../../../lib/connector-name.ts";
import { connectorsPath, connectorsQuery, json } from "../../../lib/connectors.ts";
import { Field } from "../../auth/parts.tsx";
import { FooterButtons } from "../parts.tsx";

export interface FormProps {
  project: Project;
  /** The footer's left side: Back, Skip for now or Cancel. */
  secondary: ReactNode;
  onAdded: (results: ConnectorAdded[]) => void;
}

export const check = <T,>(project: Project, body: ConnectorCheckBody) =>
  api<T>(`${connectorsPath(project.id)}/check`, json("POST", body));

export const add = (project: Project, body: ConnectorAddBody) =>
  api<ConnectorAdded>(connectorsPath(project.id), json("POST", body));

export const message = (error: unknown) => (error as Error).message;

export function Footer({ secondary, children }: { secondary: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="flex flex-col gap-3 md:flex-row">{secondary}</div>
      <FooterButtons>{children}</FooterButtons>
    </>
  );
}

// ---------------------------------------------------------------------------
// Name: the connector's own name, last before Connect
// ---------------------------------------------------------------------------

/**
 * The Name field's state. It starts as the suggested name ("Example Umami",
 * numbered when the project already has one) until the person types.
 */
export function useNameField(project: Project, type: ConnectorType) {
  const taken = useQuery(connectorsQuery(project.id)).data?.connectors.map((c) => c.name);
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const value = typed ?? suggestedName(project.name, type, taken);
  return {
    value,
    error,
    onChange: (next: string) => {
      setTyped(next);
      setError(undefined);
    },
    /** The name to send, or undefined after putting the problem under the field. */
    valid: (): string | undefined => {
      const problem = connectorNameError(value);
      setError(problem ?? undefined);
      return problem ? undefined : value.trim();
    },
    /** A refusal about the name goes under the field; true when it did. */
    refused: (error: unknown): boolean => {
      if (!isNameRefusal(error)) return false;
      setError((error as Error).message);
      return true;
    },
  };
}

type NameState = ReturnType<typeof useNameField>;

export function NameInput({ field, disabled }: { field: NameState; disabled: boolean }) {
  return (
    <Field
      label="Name"
      autoComplete="off"
      value={field.value}
      disabled={disabled}
      error={field.error}
      onChange={(e) => field.onChange(e.target.value)}
      description="To tell connectors apart. You can change it later."
    />
  );
}
