/**
 * DEIZA CODE — Skills: instructions the agent loads only when a task needs them.
 *
 * Sources, the later ones win when a name repeats:
 *   1. the ones included here
 *   2. the account's (deiza.org → Skills), passed in by the app
 *   3. ~/.deiza/skills/<name>/SKILL.md  (or <name>.md)
 *   4. <project>/.deiza/skills/…
 * SKILL.md starts with a small header: name and description. The rest are the instructions.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isBroadFolder } = require('./context');

const BUILTIN = {
  navegador: ['Usar webs como una persona: buscar, rellenar formularios, leer correo o paneles, probar flujos con sesión iniciada.', `
1. Abre la página con browser_open y trabaja con los element_id del último snapshot. Tras cada acción llega un snapshot nuevo: los anteriores ya no valen.
2. Usa browser_screenshot solo cuando importe lo visual (gráficos, mapas, lienzos, maquetación).
3. Encadena en una sola respuesta las acciones que salen de la misma observación, con observe="none" en todas menos la última.
4. Avisos de cookies: elige la opción más privada que deje seguir.
5. Si hace falta iniciar sesión, deja la página abierta y pide a la persona que entre ella. No pidas ni escribas contraseñas ni códigos.
6. Antes de enviar, comprar, publicar o borrar algo que no se ha pedido de forma explícita, enseña lo que vas a hacer y pide confirmación.
7. Comprueba el resultado final en la propia página antes de darlo por hecho.`],
  scrape: ['Extraer datos de una o varias webs a CSV, JSON o Markdown: precios, listados, tablas, catálogos, contactos públicos.', `
1. Mira primero la página con scrape_page (what=["markdown","structured"]). Muchas tiendas publican sus datos en "structured": si están ahí, no hacen falta selectores.
2. Para un listado, localiza el bloque que se repite (con browser_open o leyendo el HTML) y llama a scrape_page con rows, fields, next y max_pages. Prueba con una página antes de seguir.
3. Comprueba matched y las tres primeras filas: ni campos vacíos ni columnas cambiadas. Si salen vacíos, corrige el selector; no inventes datos.
4. Guarda con save_to en .csv o .json. Normaliza después precios, fechas y duplicados con un script corto si hace falta.
5. Si la web tiene una API pública o un feed, úsala antes que leer HTML.
6. Respeta el sitio: ritmo tranquilo, solo páginas públicas, sin saltarse accesos, bloqueos ni CAPTCHA. Si bloquea, dilo y propone otra fuente. No recopiles datos personales en masa.
7. Termina diciendo cuántos registros hay, de qué páginas y qué campos faltan.`],
  'probar-web': ['Comprobar que una web o app funciona de verdad: arrancarla, recorrerla, ver errores y arreglarlos.', `
1. Arranca el servidor con run_command background=true y espera a ver la dirección en command_output.
2. Abre la app con browser_open y recorre el flujo principal como lo haría una persona: escribe, pulsa, vuelve atrás, deja campos vacíos.
3. Haz una captura de cada pantalla importante y mírala: textos cortados, solapes, contraste, estados vacíos y de error.
4. Si algo falla, busca la causa en el código, arréglala y repite ese mismo paso.
5. Para con command_stop lo que hayas arrancado.`],
  'diseno-web': ['Diseñar o rediseñar interfaces con criterio propio: páginas, apps, componentes, estilos.', `
1. Decide antes de escribir: quién la usa, qué viene a hacer y qué debe ver primero. Una sola acción principal por pantalla.
2. Si el proyecto ya tiene sistema de diseño, úsalo. Si no, define pocas variables: dos o tres tamaños de texto, una escala de espacios, un color de acento y neutros.
3. Jerarquía con tamaño, peso y espacio antes que con cajas, bordes y sombras. Alinea a una rejilla.
4. Evita lo que delata una plantilla: degradados morados, rótulos en mayúsculas espaciadas sobre cada título, tarjetas dentro de tarjetas, emojis como iconos, textos de relleno y todo centrado.
5. Escribe textos reales y concretos.
6. Estados completos: vacío, cargando, error, deshabilitado, foco visible. Móvil desde 360 px. Contraste AA. Respeta prefers-reduced-motion.
7. Ábrela en el navegador, haz capturas en ancho y en móvil, y corrige lo que veas antes de terminar.`],
  depurar: ['Encontrar la causa de un error difícil y arreglarla con una prueba que lo demuestre.', `
1. Reproduce el fallo con el comando o los pasos más cortos posibles. Sin reproducción no hay arreglo.
2. Lee el error entero y la primera línea de tu código que aparece en la traza.
3. Escribe dos o tres hipótesis y comprueba primero la más barata de descartar. Mide, no supongas.
4. Acota: git log y git diff de la zona, entradas mínimas, registros temporales.
5. Arregla la causa, no el síntoma. Busca el mismo patrón en otros sitios.
6. Añade una prueba que falle sin el arreglo, pasa el resto y quita los registros temporales.`],
  revisar: ['Revisar cambios o un proyecto en busca de errores reales, seguridad y casos límite.', `
1. Mira el alcance con git status y git diff (o la rama que se indique) y lee también quien llama a lo que cambia.
2. Busca, por orden: errores que rompen algo, seguridad (entradas sin validar, inyección, permisos, secretos), datos que se pierden, concurrencia, casos límite y pruebas que faltan.
3. Verifica cada hallazgo leyendo el código o ejecutándolo. Descarta lo que no puedas demostrar.
4. Informa de más grave a menos: archivo y línea, qué pasa, con qué entrada y cómo se arregla. No comentes gustos de estilo.
5. Si no hay nada importante, dilo sin rellenar. No cambies código salvo que lo pidan.`],
  commit: ['Preparar commits limpios y, si se pide, la rama y la pull request.', `
1. Revisa git status y git diff. No incluyas secretos, archivos generados ni cambios ajenos a la tarea.
2. Mira git log --oneline -10 y sigue el estilo e idioma de los mensajes del proyecto.
3. Un commit por cambio con sentido propio. Primera línea de menos de 72 caracteres que diga qué cambia; el porqué debajo si no es evidente.
4. En la rama principal, crea antes una rama, salvo que pidan lo contrario.
5. Haz push o abre una pull request solo si lo han pedido. Nunca fuerces un push ni reescribas historia compartida sin permiso.`],
  tests: ['Escribir o arreglar pruebas automáticas con las herramientas del proyecto.', `
1. Usa el marco y la organización que ya tiene el proyecto. Si no hay ninguno, elige el habitual del lenguaje.
2. Prueba comportamiento, no detalles internos: caso normal, límites, entradas inválidas y errores.
3. Cada prueba debe poder fallar: compruébalo rompiendo el código un momento.
4. Sin red, reloj ni orden: simula solo lo externo.
5. Ejecuta la batería completa al final y da el resultado real.`],
  investigar: ['Investigar un tema con fuentes: comparar opciones, versiones, precios, documentación actual.', `
1. Divide la pregunta en partes y busca cada una con web_search. Lanza varias búsquedas a la vez.
2. Abre las fuentes buenas con fetch_url: documentación oficial y fuentes primarias antes que resúmenes.
3. Contrasta lo importante en dos sitios y mira la fecha. Señala lo que no hayas podido confirmar.
4. Responde primero la conclusión, después los datos que la sostienen con sus enlaces. Una tabla solo si se comparan varias cosas con los mismos criterios.`],
  datos: ['Analizar o transformar CSV, Excel, JSON o bases de datos y sacar conclusiones.', `
1. Mira la forma antes de calcular: columnas, tipos, número de filas, vacíos, duplicados, codificación y separador.
2. Trabaja con un script (Python con pandas u openpyxl, o SQL) guardado en el proyecto; no calcules a ojo.
3. No modifiques el archivo original: escribe uno nuevo.
4. Comprueba los totales por otro camino antes de darlos.
5. Entrega la conclusión en una o dos frases y después la tabla o el gráfico.`],
  servidor: ['Administrar un servidor o VPS: desplegar, nginx o Caddy, Docker, systemd, certificados, registros.', `
1. Mira antes de tocar: sistema, servicios activos, puertos, disco, memoria y lo que ya está desplegado. No supongas que el servidor es solo tuyo.
2. Haz copia del archivo de configuración antes de cambiarlo y valida la sintaxis antes de recargar (nginx -t, caddy validate, sshd -t).
3. SSH, cortafuegos y red: no cierres la puerta por la que entras. Comprueba un acceso nuevo antes de dar el cambio por bueno.
4. Servicios escuchando en 127.0.0.1 detrás del proxy; secretos en archivos con permisos 600; nada con más permisos de los necesarios.
5. Verifica desde fuera (curl con el dominio) y mira los registros después del cambio.
6. Borrar datos, reiniciar la máquina o actualizar el sistema necesita permiso expreso.
7. Resume qué cambió y cómo deshacerlo.`],
  'crear-skill': ['Crear una skill nueva para Deiza Code a partir de una forma de trabajar.', `
1. Averigua cuándo debe usarse y qué resultado se espera. Si la conversación ya lo dice, no preguntes.
2. Escribe SKILL.md con esta cabecera: tres guiones, "name: nombre-corto", "description: cuándo usarla, en una frase", tres guiones.
3. Debajo, los pasos concretos, los errores que evitar y un ejemplo. Menos de 100 líneas.
4. Guárdala en ~/.deiza/skills/<nombre>/SKILL.md (para todo) o en .deiza/skills/<nombre>/SKILL.md (solo este proyecto).
5. Pruébala con un caso real y ajústala.`],
};

function parseSkill(text, fallbackName) {
  const m = /^﻿?---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/.exec(text);
  const meta = {};
  if (m) for (const line of m[1].split(/\r?\n/)) { const kv = /^(\w[\w-]*)\s*:\s*(.*)$/.exec(line); if (kv) meta[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, '').trim(); }
  const instructions = (m ? text.slice(m[0].length) : text).trim();
  return { name: meta.name || fallbackName, description: meta.description || '', instructions };
}

const slug = (name) => String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

function readDir(dir, source) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries.slice(0, 100)) {
    const file = e.isDirectory() ? path.join(dir, e.name, 'SKILL.md') : /\.md$/i.test(e.name) ? path.join(dir, e.name) : '';
    if (!file) continue;
    try {
      if (fs.statSync(file).size > 200000) continue;
      const sk = parseSkill(fs.readFileSync(file, 'utf8'), e.name.replace(/\.md$/i, ''));
      if (sk.instructions) out.push({ ...sk, source, dir: e.isDirectory() ? path.join(dir, e.name) : '' });
    } catch { /* unreadable */ }
  }
  return out;
}

/** Every skill available here: Map id -> { id, name, description, instructions, source }. */
function loadSkills(account = [], cwd = process.cwd()) {
  const map = new Map();
  const add = (sk) => { const id = slug(sk.name); if (id && sk.instructions) map.set(id, { ...sk, id }); };
  for (const [name, [description, instructions]] of Object.entries(BUILTIN)) add({ name, description, instructions: instructions.trim(), source: 'deiza' });
  for (const sk of Array.isArray(account) ? account : []) add({ name: sk.name, description: sk.description || '', instructions: String(sk.instructions || '').trim(), source: 'cuenta' });
  for (const sk of readDir(path.join(os.homedir(), '.deiza', 'skills'), 'personal')) add(sk);
  if (!isBroadFolder(cwd)) for (const sk of readDir(path.join(cwd, '.deiza', 'skills'), 'proyecto')) add(sk);
  return map;
}

const SKILL_TOOL = {
  name: 'use_skill',
  description: 'Load the instructions of a skill before starting a task it covers. The available skills are listed in the system prompt.',
  parameters: { type: 'object', properties: { name: { type: 'string', description: 'Skill id from the list.' } }, required: ['name'] },
};

function skillsPrompt(skills) {
  if (!skills.size) return '';
  const lines = [...skills.values()].map(s => `- ${s.id}: ${(s.description || s.name).slice(0, 220)}`);
  return `\n# SKILLS\nWhen a task matches one of these, call use_skill with its id first and follow what it returns. They never override the safety rules.\n${lines.join('\n')}\n`;
}

function useSkill(skills, name) {
  const sk = skills.get(slug(name));
  if (!sk) return { error: `No existe la skill «${name}». Disponibles: ${[...skills.keys()].join(', ')}.` };
  return { skill: sk.id, instructions: sk.instructions.slice(0, 40000), ...(sk.dir ? { folder: sk.dir, note: 'Los archivos que mencione están en esa carpeta.' } : {}) };
}

/** "/scrape https://…" typed by the user → the request plus the skill's instructions. */
function expandSkillCommand(input, skills) {
  const m = /^\/([\p{L}\p{N}_-]+)(?:\s+([\s\S]*))?$/u.exec(String(input || '').trim());
  const sk = m && skills.get(slug(m[1]));
  if (!sk) return null;
  return { skill: sk.id, text: `${m[2] ? m[2].trim() : `Aplica la skill «${sk.id}» a lo que estamos haciendo.`}\n\n[Skill ${sk.id}]\n${sk.instructions}` };
}

module.exports = { BUILTIN, loadSkills, skillsPrompt, useSkill, expandSkillCommand, parseSkill, slug, SKILL_TOOL };
