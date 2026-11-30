import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { LECTURAS, toolSchemas, type ToolName } from "./protocolo";

const descripciones: Record<ToolName, string> = {
  ver_sesiones: "Lista sesiones por equipo, su estado y hace cuánto se vio cada Mac.",
  mandar_encargo: "Encola un mensaje para una sesión. nueva_proyecto es un identificador del registro del Mac, nunca una ruta. Candado por acción: el encargo empieza solo, diga lo que diga el texto (las palabras como «producción» o «pagos» solo salen como etiqueta en la cola). Solo espera el «Mándalo» de quien administra el Puente en su app (vuelve «por_confirmar» con el motivo; no hay herramienta para confirmarlo desde aquí) si el proyecto está en PROYECTOS_CARA, si no se sabe el proyecto, si la sesión no tiene rama propia (o está en main) o si se ha puesto el candado en «total». Lo peligroso lo frena el Mac al ir a hacerlo: si la sesión necesita una acción real (enviar algo fuera, escribir fuera de su carpeta…), acaba en «duda» con la orden exacta, y se aprueba respondiendo «Sí» a esa duda; esa respuesta la confirma quien administra el Puente con Face ID y vale para esa orden exacta, una vez. solo_lectura=true: preguntas y análisis que no cambian nada; la sesión solo puede leer y buscar (sin Bash, sin editar, sin conectores). Si necesita cambiar algo, acaba en «duda». marca (opcional): una marca única; mandar dos veces la misma devuelve el encargo que ya existe (repetido: true) en vez de crear otro. Sin marca, el mismo texto, proyecto y sesión mientras el primero sigue vivo también cuenta como repetido.",
  ver_estado: "Consulta un encargo por id o el último de una sesión (entre todos los equipos).",
  leer_resultado: "Lee el resumen final o la duda de un encargo.",
  responder_duda: "Contesta un encargo en duda con otro mensaje a la misma sesión y equipo. Si la duda trae «accion_pendiente» (una orden que el Mac frenó), responder «Sí» la permite una sola vez, tal cual, y solo cuando quien administra el Puente lo confirme con Face ID en su app; cualquier otra respuesta no la permite.",
  cambiar_modelo: "Encola un cambio de modelo/esfuerzo para la sesión, sin ejecutar un mensaje.",
  ver_cola: "Cola de cada Mac: lo que espera (con su puesto y por qué espera), lo que trabaja y qué se puede hacer con cada uno; y lo terminado desde «desde» (por defecto, últimas 24 h) con su gasto.",
  cancelar_encargo: "Cancela un mensaje que aún no ha empezado. No toca los demás.",
  editar_encargo: "Cambia el texto de un mensaje que aún no ha empezado. Con el candado puesto se vuelve a medir el texto nuevo: si no pasa solo, espera el «Mándalo» de quien administra el Puente. Lo que ya esperaba el «Mándalo» lo sigue esperando.",
  mover_en_cola: "Sube o baja un puesto un mensaje en la cola de su Mac.",
  cerrar_colgado: "Cierra un encargo que sale «en_curso» pero está colgado (más de 6 h 15 min sin señal: el Mac corta cualquier encargo a las 6 h). No para nada en el Mac: solo lo quita de la cola. Nunca cierra el último encargo de una sesión que el Mac dice que trabaja ahora.",
  cerrar_colgados: "Cierra de una vez todos los encargos colgados (misma regla que cerrar_colgado). Devuelve cuáles cerró y cuáles respetó.",
  pausar_encargo: "Pausa un encargo que está trabajando: el Mac lo detiene y guarda su conversación. Se sigue con retomar_encargo. Solo con Macs al día (versión 3).",
  parar_encargo: "Para con seguridad un encargo que está trabajando: antes de detenerse guarda en git (commit WIP, sin push) y deja NOTA-PARADA.md con por dónde iba. Se puede retomar después.",
  retomar_encargo: "Retoma un encargo pausado o parado: la misma sesión sigue donde lo dejó (misma conversación). Va el primero de su cola.",
  ver_pasaron_solos: "Registro de los encargos que pasaron el candado solos (sin Face ID) desde «desde» (por defecto, últimas 24 h; como mucho 7 días): id, sesión, hora, nivel y por qué. Sin el texto de los encargos. Dice también el modo del candado (accion, apagado, total o abierto).",
  mover_a_equipo: "Pasa un mensaje que aún no ha empezado al otro Mac (por el nombre de su equipo). Va al final de su cola.",
};

export function registrarHerramientas(
  server: McpServer,
  invocar: (nombre: string, entrada: unknown) => Promise<CallToolResult>,
) {
  for (const nombre of Object.keys(toolSchemas) as ToolName[]) {
    const lectura = LECTURAS.includes(nombre);
    server.registerTool(nombre, {
      description: descripciones[nombre], inputSchema: toolSchemas[nombre],
      annotations: { readOnlyHint: lectura, destructiveHint: nombre === "cancelar_encargo", idempotentHint: lectura, openWorldHint: false },
    }, async (entrada: unknown) => invocar(nombre, entrada));
  }
  // Validación Zod en Buzon, después de auditar. El handler por defecto del SDK
  // rechazaría los límites antes de ejecutar el callback, perdiendo ese historial.
  server.server.setRequestHandler(CallToolRequestSchema, (req) => invocar(req.params.name, req.params.arguments ?? {}));
}
