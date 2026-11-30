import { ZodError } from "zod";

export class ErrorPeticion extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export function errorPublico(error: unknown): { status: number; error: string } {
  if (error instanceof ErrorPeticion) return { status: error.status, error: error.message };
  if (error instanceof ZodError) return {
    status: 400,
    error: error.issues.map((i) => `${i.path.join(".") || "entrada"}: ${i.message}`).join("; "),
  };
  return { status: 500, error: "Error interno del conector" };
}
