# Side chat para OpenCode Rune

**Pregunta al lado del hilo en el que estás.** Un side chat bifurca la sesión que tienes delante y la abre como página junto a la original, así la pregunta no entra en la conversación en la que trabajas.

## Qué hace

- **Bifurca, no responde.** El side chat es una copia de la sesión en el momento de abrirlo. Lo que preguntas ahí no vuelve al hilo principal.
- **Una página de sesión de verdad.** Timeline, composer, selectores de agente y modelo, Add para dar contexto, Send y Stop: el mismo mobiliario que un chat normal.
- **Al lado del hilo.** Vive en el panel lateral de la sesión de la que sale, para leer los dos a la vez.
- **El hilo principal sigue trabajando.** El fork es otra sesión del servidor de OpenCode; la original no se toca.

## Instalar

1. Copia esta carpeta en la carpeta de plugins de Rune:
   - Windows: `%APPDATA%\rune-opencode\plugins\sidechat`
2. Abre **Settings › Extensions › Plugins** y activa **Side chat**.
3. Recarga la app si la pestaña no aparece.

Requiere OpenCode Rune 1.13 o superior. El plugin trae los módulos `.js` que cargan Rune dev-1391 y posteriores, junto al árbol `.luau` que cargan las versiones anteriores; cada build elige su lenguaje.

## Privacidad

El plugin habla solo con el servidor de OpenCode al que la app ya está conectada. No manda nada a ningún otro sitio y no guarda datos propios más allá de la sesión del side chat que guarda el servidor.

## Licencia

MIT. Ver [LICENSE](LICENSE).
