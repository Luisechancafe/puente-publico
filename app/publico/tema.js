// Pone el tema (oscuro por defecto; claro si la persona lo eligió; «como el aparato» sigue al sistema) antes de pintar, para que no parpadee.
(() => {
  let v = null; try { v = localStorage.getItem('puente-tema'); } catch {}
  const claro = v === 'claro' || (v === 'sistema' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.tema = claro ? 'claro' : 'oscuro';
  const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = claro ? '#FAF7F2' : '#0E0E0F';
})();
