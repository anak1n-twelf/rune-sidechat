# Side chat para OpenCode Rune

**Dos proyectos, dos chats, una ventana.** Ten un segundo chat en su propia columna, con cualquier proyecto y sesión, mientras trabajas en el principal. O bifurca el hilo en el que estás y pregunta al lado, para que la pregunta no entre en la conversación.

## El segundo chat

- **Cualquier proyecto.** Su lista agrupa tus sesiones por proyecto; continúa una o empieza otra en cualquier carpeta.
- **Se queda.** Cambia de pestaña o reinicia la app: el chat y el ancho de la columna siguen como los dejaste.
- **Abrir al lado.** Desde el menú de una sesión, el menú + del panel lateral o `Ctrl+Alt+D`.
- **Intercambiar.** Un botón lo cambia con el chat principal.
- **Responde ahí.** Las preguntas y los permisos que pide el agente se contestan en la columna.

## Chats laterales

- **Bifurca, no responde.** El side chat es una copia de la sesión en el momento de abrirlo. Lo que preguntas ahí no vuelve al hilo principal.
- **Una página de sesión de verdad.** Timeline, composer, selectores de agente y modelo, Add para dar contexto, Send y Stop: el mismo mobiliario que un chat normal.
- **Al lado del hilo.** Vive en el panel lateral de la sesión de la que sale, para leer los dos a la vez.
- **El hilo principal sigue trabajando.** El fork es otra sesión del servidor de OpenCode; la original no se toca.
- **Empieza donde estés.** Abre un chat lateral desde el menú de un mensaje, una fila de sesión o el menú + del compositor; el fork queda fuera de la lista de sesiones sin archivarse.

## Instalar

1. Copia esta carpeta en la carpeta de plugins de Rune:
   - Windows: `%APPDATA%\rune-opencode\plugins\sidechat`
2. Abre **Settings › Extensions › Plugins** y activa **Side chat**.
3. Recarga la app si la pestaña no aparece.

Requiere OpenCode Rune 1.22 o superior (contrato de API de plugins 1.22). El plugin trae los módulos `.js` que cargan Rune dev-1391 y posteriores. El árbol `.luau` se retiró el 2026-12-08.

En Rune 1.1.1 y posteriores, al activar el plugin la app pide aprobar la capability `server-write`: hace falta para bifurcar o crear sesiones, enviar prompts, responder preguntas, cambiar de modelo y parar u ocultar el side chat en el servidor de OpenCode. Leer sesiones y modelos, copiar texto y la UI no necesitan ninguna capability privilegiada.

## Privacidad

El plugin habla solo con el servidor de OpenCode al que la app ya está conectada. No manda nada a ningún otro sitio y no guarda datos propios más allá de qué chat muestra la columna y su ancho.

## Licencia

MIT. Ver [LICENSE](LICENSE).
