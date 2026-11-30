// Datos de EJEMPLO. Solo salen cuando aún no hay datos reales en este Mac, y siempre con la marca «EJEMPLO».
// Las horas son relativas a «ahora»: la demo se ve igual cualquier día.
const hace = (ahora, min) => new Date(ahora - min * 60_000).toISOString();

export function colaEjemplo(ahora) {
  return {
    hora: hace(ahora, 2),
    encargos: [
      { id: 'enc_ejemplo_web', equipo: 'mac-1', sesion: 'Web de ejemplo', proyecto: 'web-ejemplo', tipo: 'encargo', estado: 'por_confirmar', nivel: 3,
        texto: 'Publica en producción la página nueva de precios. Antes pasa las pruebas y haz una copia de la versión de ahora.',
        modelo: 'sonnet', esfuerzo: 'high', creado: hace(ahora, 14), quien: 'chat' },
      { id: 'enc_ejemplo_limpieza', equipo: 'mac-1', sesion: 'Limpieza nocturna', proyecto: 'proyecto-a', tipo: 'encargo', estado: 'por_confirmar', nivel: 2,
        texto: 'Borra las 12 carpetas de trabajo que ya están en GitHub y llevan más de 14 días sin tocar.',
        modelo: 'haiku', esfuerzo: 'low', creado: hace(ahora, 50), quien: 'chat' },
      { id: 'enc_ejemplo_duda', equipo: 'mac-2', sesion: 'Fotos de ejemplo', proyecto: 'proyecto-b', tipo: 'encargo', estado: 'duda',
        resumen: '¿Guardo las fotos de la web en la nube o en el disco del Mac? En la nube ocupan 4 GB de tu espacio.',
        opciones: ['En la nube', 'En el Mac'], texto: 'Ordena las fotos de la web.', modelo: 'sonnet', esfuerzo: 'medium', creado: hace(ahora, 95) },
      { id: 'enc_ejemplo_curso', equipo: 'mac-1', sesion: 'Enlaces rotos', proyecto: 'web-ejemplo', tipo: 'encargo', estado: 'en_curso',
        texto: 'Mira los enlaces rotos de la web.', creado: hace(ahora, 30) },
    ].map((e) => ({ ...e, ejemplo: true })),
  };
}

export function avisosEjemplo(ahora) {
  return [
    { clave: 'ejemplo:sesion-caduca', nivel: 'mal', titulo: 'La sesión de Claude de mac-1 caduca hoy', texto: 'Caduca a las 11:15. Sin ella se paran las tareas.',
      pasos: ['En mac-1, abre la Terminal.', 'Escribe: claude auth login'], hora: hace(ahora, 60), pieza: 'ejemplo' },
    { clave: 'ejemplo:gasto-doble', nivel: 'atento', titulo: 'Hoy gastas más de lo normal', texto: 'Van 3,40 $. Lo normal son 2,10 $ al día.', hora: hace(ahora, 35), pieza: 'ejemplo' },
  ].map((a) => ({ ...a, ejemplo: true }));
}
