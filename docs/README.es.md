<p align="center">
  <img src="images/hero-en.png" alt="DeepSeek Harness Remote — Conéctate una vez y trabaja desde cualquier lugar." width="100%">
</p>

<p align="center">
  <a href="../README.md">English</a>
  &nbsp;·&nbsp;
  <a href="README.zh.md">中文</a>
  &nbsp;·&nbsp;
  <a href="README.ja.md">日本語</a>
  &nbsp;·&nbsp;
  <a href="README.pt-BR.md">Português</a>
  &nbsp;·&nbsp;
  <a href="README.ru.md">Русский</a>
  &nbsp;·&nbsp;
  <strong>Español</strong>
  &nbsp;·&nbsp;
  <a href="README.vi.md">Tiếng Việt</a>
</p>

<p align="center">
  <a href="README.md"><img src="https://img.shields.io/badge/Documentaci%C3%B3n-blue?logo=googledocs&amp;logoColor=white" alt="Documentación"></a>
  <a href="https://dsh.r2049.cn/app"><img src="https://img.shields.io/badge/Web-4D6BFE?logo=googlechrome&amp;logoColor=white" alt="Web"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/releases/latest"><img src="https://img.shields.io/badge/Android-3DDC84?logo=android&amp;logoColor=white" alt="Android"></a>
  <a href="https://github.com/liguobao/ds-harness-remote/issues/20"><img src="https://img.shields.io/badge/iOS-000000?logo=apple&amp;logoColor=white" alt="iOS"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ds-harness-remote"><img src="https://img.shields.io/npm/v/ds-harness-remote?color=CB3837&amp;logo=npm" alt="npm"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
  <a href="../apps/server/README.md"><img src="https://img.shields.io/badge/Alojamiento%20propio-Docker-2496ED?logo=docker&amp;logoColor=white" alt="Alojamiento propio"></a>
  <a href="https://dshfind.com/en/plugins/liguobao/ds-harness-remote?ref=badge"><img src="https://dshfind.com/api/badge/liguobao/ds-harness-remote?metric=downloads&amp;lang=en" alt="Descargas en dshfind"></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/177732" target="_blank"><img src="https://trendshift.io/api/badge/repositories/177732" alt="liguobao%2Fds-harness-remote | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</p>

## Conéctate una vez y sigue trabajando desde cualquier dispositivo

Retoma la misma sesión de DeepSeek Harness desde el móvil, otro ordenador o el navegador.

Harness sigue ejecutándose en tu equipo de trabajo y conserva los espacios de trabajo, las herramientas y la configuración de cada proyecto. DS Harness Remote te ofrece otra ventana a ese entorno.

Si usas la última versión de DeepSeek Harness Desktop, basta con instalar el paquete `ds-harness-remote`.

## Funciones principales

- Accede a tu instancia local de Harness desde otro ordenador, un dispositivo móvil o la web. Además de DSH, puedes usar Codex, Cursor y Antigravity.
- Al instalar el plugin ya puedes trabajar en la interfaz nativa de DeepSeek Harness Desktop, sin tener que usar otra interfaz para las sesiones remotas.
- Crea espacios de trabajo, configura modelos y cambia de modelo durante la conversación igual que en local.
- **[Modelos compartidos entre dispositivos](model-sharing.md)** — Comparte un modelo una vez y úsalo desde otros dispositivos mediante una conexión con cifrado de extremo a extremo. El agente y la conversación se quedan en tu dispositivo.
- El host de Harness no necesita una IP pública ni puertos abiertos a internet. Conéctate desde cualquier lugar con acceso a internet mediante un canal bidireccional con cifrado de extremo a extremo.
- Remote da prioridad a las conexiones P2P directas. Si fallan, prueba nodos TURN distribuidos por todo el mundo y, como último recurso, varios servidores Relay.
- Desde la barra lateral de Harness puedes explorar los archivos del espacio de trabajo, abrir vistas previas de solo lectura, usar la terminal remota y previsualizar servicios locales de desarrollo autorizados.
- [Remote Tools](remote-tools.md) se carga bajo demanda. El agente puede localizar hosts y espacios de trabajo, crear y gestionar sesiones de Harness, consultar el historial, esperar a que termine una tarea, solicitar su interrupción y transferir archivos autorizados.
- Abre espacios de trabajo nativos de Codex mediante App Server y de otras herramientas como Cursor, Google Antigravity, Pi, OpenCode, Claude Code y Harness Agent mediante las integraciones ACP. Puedes explorar archivos y usar la terminal a distancia.
- Elige el cliente para Android, iOS, HarmonyOS, la web o el propio DSH.
- Varios clientes pueden conectarse a la vez al mismo host de Harness. Las llamadas RPC y los flujos de datos se aíslan por conexión.
- [Ejemplo de autorización RPC para plugins de terceros](../examples/dsh-rpc-demo/README.md) — Un único interruptor por plugin controla el acceso a RPC, Fetch y WebServer.

## Clientes compatibles

| Cliente | Formato | Estado | Notas |
| --- | --- | --- | --- |
| Plugin de DSH | Barra lateral Remote | Compatible | Puedes controlar otros dispositivos o aceptar conexiones |
| Web | Sitio web | Compatible | Abre [https://dsh.r2049.cn](https://dsh.r2049.cn) para usar la interfaz nativa de Harness |
| Android | Aplicación nativa | Compatible | Descarga el APK desde [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest). Consulta la [guía de Android](../apps/android/README.md) |
| HarmonyOS | Aplicación nativa | Compatible | Descárgala desde [Releases](https://github.com/liguobao/ds-harness-remote/releases/latest) |
| DSH Go | Aplicación de ccch1mneyyy | Compatible | Más información en [ccch1mneyyy/dsh-go](https://github.com/ccch1mneyyy/dsh-go) |
| iOS | TestFlight | Compatible | Aún no está disponible al público. Consulta la [incidencia n.º 20](https://github.com/liguobao/ds-harness-remote/issues/20) |
| Linux | Servidor en la nube | Compatible | Inicia sesión en el [sitio oficial](https://dsh.r2049.cn/) para instalarlo con un clic |

Cuando varios clientes se conectan al mismo host, cada conexión mantiene separados sus flujos de datos y llamadas RPC.

## Instalación

### DeepSeek Harness Desktop

En DeepSeek Harness Desktop, abre **Extensions / Plugin management**, elige la instalación desde **npm** e introduce `ds-harness-remote`. Reinicia Desktop tras la instalación.

También puedes instalar el plugin con el lanzador oficial `dsh`.

`dsh plugin --profile desktop add -w ds-harness-remote`

Desde DSH 0.2.2, si instalaste el plugin con npm, puedes comprobar la versión y actualizarlo con un clic desde la página de plugins. Si la actualización en caliente falla, DSH intenta restaurar la versión anterior. Si lo instalaste desde GitHub o mediante un enlace local, primero [cambia a npm](installation.md#online-updates-in-dsh-plugin-management).

## Clientes

El equipo del proyecto mantiene DSH Remote, una aplicación móvil de código abierto.

### Cliente para Android

Descarga el APK más reciente desde [GitHub Releases](https://github.com/liguobao/ds-harness-remote/releases/latest) e inicia sesión con la misma cuenta para ver tus hosts.

### Cliente para iOS

- [Participa en la beta privada](https://github.com/liguobao/ds-harness-remote/issues/20)

## Clientes de terceros

- Con [ccch1mneyyy/dsh-go](https://github.com/ccch1mneyyy/dsh-go) puedes ejecutar DSH en el móvil o controlar a distancia el DSH de tu ordenador.

## Primeros pasos

1. Abre **Remote** en la barra lateral de DeepSeek Harness.
2. Elige cómo iniciar sesión, por ejemplo, con Zhihu, GitHub, Google o QQ.
3. En el otro dispositivo, instala el mismo plugin en DeepSeek Harness y repite los pasos 1 y 2 con la misma cuenta y el mismo método de acceso. También puedes usar Remote Web, iOS, Android o DSH Go sin instalar plugins en el cliente.
4. Selecciona un host conectado y abre un espacio de trabajo existente o busca una carpeta en el host y ábrela.

Por defecto se usa el servidor Remote que ofrece el proyecto en [https://dsh.r2049.cn](https://dsh.r2049.cn).

Si estás fuera de Asia, también puedes usar [https://ds-harness-remote.com](https://ds-harness-remote.com).

Si prefieres alojarlo tú mismo, el repositorio incluye un [servidor mínimo](../apps/server/README.md). Coordina conexiones WebRTC por LAN, P2P y TURN e incluye un servidor Relay para tráfico cifrado. Para usar TURN debes desplegar coturn por tu cuenta. Todavía no ofrece todas las funciones del servicio Remote Web alojado por el proyecto.

## Capturas de pantalla

### Escritorio

En otro ordenador, selecciona un host conectado y abre DSH o un espacio de trabajo ACP desde el panel remoto. La sesión se ejecuta en la interfaz nativa de Harness. En la parte superior verás el host actual, los detalles de la ruta P2P y el estado del cifrado de extremo a extremo.

<p align="center">
  <img src="images/desktop-showcase-en.png" alt="Sesión de escritorio, estado del cifrado P2P y panel remoto con varios motores" width="100%">
</p>

Para impedir que este ordenador controle otros hosts, abre la lista de hosts en [el sitio web](https://dsh.r2049.cn/) y activa el modo «Solo conexiones entrantes». Este equipo dejará de ver los demás dispositivos de la cuenta, pero podrás seguir conectándote a él desde la web y otros clientes.

### Android

- Elige el tema claro u oscuro. Desde el menú lateral puedes cambiar rápidamente entre hosts conectados y espacios de trabajo ACP de distintos motores.
- En el Centro de aplicaciones puedes acceder a [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) y [SenmuuuuW/dsh-Grind](https://github.com/SenmuuuuW/dsh-Grind) y consultar tu cuota de uso.
- Envía mensajes con texto e imágenes, cambia de modelo, ajusta el nivel de razonamiento, previsualiza archivos en tarjetas, revisa cambios en el visor nativo de Git Diff y usa la terminal remota.

<p align="center">
  <img src="images/mobile-showcase-en.png" alt="Android con menú de hosts y ACP, conversación con entrega de archivos y revisión de cambios de Git" width="100%">
</p>

La opción global «Conversaciones compactas» de la aplicación móvil está desactivada por defecto. El cambio se aplica la próxima vez que abras una conversación.

## Cómo funciona

```text
DSH Desktop / Remote Web / Android
  ↔ Canal autenticado con cifrado de extremo a extremo
Plugin Remote en el host
  ↔ Funciones compatibles de Harness o integración opcional con Codex
Sesión o espacio de trabajo de Harness, o proyecto de Codex
```

El host de Harness no necesita exponer puertos a internet. Puedes conectarte desde cualquier lugar con acceso a internet. ds-harness-remote usa un canal bidireccional con cifrado de extremo a extremo.

El cliente pasa a usar la API nativa de Harness del host elegido. Los espacios de trabajo, las herramientas y la gestión de permisos se mantienen en ese equipo.

También puedes cambiar a distancia los ajustes de Harness y de los plugins del host. Solo se pueden editar las opciones que cada uno expone mediante la interfaz oficial de configuración.

## Espacios de trabajo ACP experimentales

El host inicia agentes locales compatibles con ACP. Las solicitudes, las respuestas en tiempo real y las aprobaciones viajan por ds-harness-remote. Cada agente usa sus propios espacios de trabajo y sesiones. Remote convierte los datos al formato de sesión de DSH sin escribir en el almacenamiento de Harness.

Todas las integraciones con agentes están desactivadas por defecto. Activa las que necesites, una por una, en los ajustes de Remote del host.

Estas son las integraciones disponibles.

- **Codex** se conecta mediante App Server y se abre desde el selector común de espacios de trabajo.
- **Cursor** usa la interfaz ACP de su CLI.
- **Antigravity (AGY)** usa un adaptador para la interfaz `stream-json` de su CLI.
- **Pi Agent (experimental)** detecta Pi y `pi-acp` una vez instalados y configurados si activas la integración. Las herramientas se ejecutan con los permisos del usuario del host y, por defecto, sin pedir confirmación para cada herramienta.
- **OpenCode** se conecta con `opencode acp` y admite espacios de trabajo e historial. Para archivar sesiones hace falta una versión con API de autenticación. Aún no se pueden restaurar sesiones archivadas.
- **Claude** usa una instancia local autorizada de `claude-agent-acp`. Al activarlo puedes enviar texto y aprobar acciones. Todavía no admite imágenes.
- **Hermes** se conecta con `hermes acp`. Al activarlo admite texto, imágenes, respuestas en tiempo real, aprobaciones y selección de modelo.
- **Kimi** se conecta con `kimi acp`. Al activarlo admite texto, imágenes, respuestas en tiempo real, aprobaciones y selección de modelo, nivel de razonamiento y modo.
- **Copilot** se conecta con `copilot --acp`. Al activarlo admite texto, respuestas en tiempo real, aprobación individual de acciones y selección de modelo, nivel de razonamiento y modo. Autopilot está desactivado.

Claude, Hermes, Kimi y Copilot permiten el acceso directo a Files y Terminal. Respetan el aislamiento de rutas del espacio de trabajo y los permisos de la terminal del host.

Para configurar agentes o desarrollar adaptadores, consulta la [guía de integración de espacios de trabajo de agentes](acp-remote.md).

En Desktop y Android, el selector de modelos de Cursor, Claude, Hermes, Kimi, Copilot, Pi, OpenCode y AGY muestra el catálogo real del host que proporciona la interfaz ACP de cada agente.

Los niveles de razonamiento dependen de lo que ofrezca cada agente. Cursor usa un proceso por sesión, así que cambiar de modelo no afecta a las demás sesiones.

## Cifrado de extremo a extremo

El cliente cifra los datos de Harness con `Noise_IK_25519_ChaChaPoly_SHA256`. Solo el host elegido puede descifrarlos.

La conexión exige comprobar que los dispositivos pertenecen a la misma cuenta y que la clave de identidad del dispositivo coincide con la fijada localmente.

El servidor coordina la conexión y ve los metadatos de red necesarios. No puede leer mensajes, solicitudes, resultados de herramientas, rutas de espacios de trabajo ni contenido de archivos remotos.

Consulta [Cifrado de extremo a extremo](end-to-end-encryption.md) para conocer la negociación inicial, el ciclo de vida de las claves, los metadatos visibles, la protección contra ataques de repetición y los límites de seguridad.

## Red y transporte

El host inicia la conexión al servidor. Para subir archivos por LAN y acceder a DSH Web en la red local, puede abrir puertos de escucha temporales en direcciones locales permitidas. No hace falta redirigir puertos en el router.

Remote negocia la ruta en el orden `LAN -> P2P -> TURN -> Relay`.

Si WebRTC no está disponible o falla la conexión, Remote recurre a un canal cifrado a través de WebSocket Relay.

Todas las rutas transportan los mismos datos cifrados con Noise y mantienen las mismas comprobaciones de identidad del host y del cliente.

Consulta [Red y transporte](network.md) para conocer la topología, los planos de control y datos, NAT, las rutas alternativas, la reconexión y el estado de las pruebas.

## Límites de seguridad

- En LAN y P2P solo pasan por el servidor los mensajes de coordinación. TURN usa el servidor de código abierto coturn y Relay reenvía los datos por WebSocket.
- Todo el tráfico de las sesiones se cifra de extremo a extremo. El servidor solo retransmite datos cifrados y no guarda sesiones en texto claro ni claves privadas de dispositivos.
- Los dispositivos de una misma cuenta se conectan sin confirmación adicional. Consulta [Confianza y permisos de los dispositivos](end-to-end-encryption.md#2-设备身份与信任).
- [Remote Tools](remote-tools.md) añade herramientas opcionales `remote_*` a las sesiones. Están activadas por defecto y se gestionan en los ajustes avanzados de Remote.
- La terminal interactiva depende del ajuste local del host `terminal.enabled`, activado por defecto. Se ejecuta con los permisos del usuario del host, independientemente de las aprobaciones del agente.
- No se ofrece una interfaz RPC genérica para herramientas ni acceso al escritorio remoto.
- El selector de espacios de trabajo solo muestra carpetas y devuelve un conjunto limitado de metadatos de directorio de solo lectura.
- La vista previa remota no permite escribir, borrar, subir ni ejecutar archivos, ni abrirlos con aplicaciones externas del host.
- Las imágenes Markdown de los mensajes siguen las mismas restricciones de rutas y enlaces simbólicos que `workspaceFiles/*`. No puedes previsualizar a distancia imágenes que estén fuera del espacio de trabajo de la sesión o a las que se acceda mediante enlaces simbólicos. Guarda los gráficos y las imágenes en ese espacio o ábrelos en el host.
- Codex Remote y Agent ACP son opcionales. Puedes desactivarlos. Se aplican las mismas restricciones de cifrado y permisos del host que en las demás funciones de Remote.
- Al eliminar un dispositivo se invalidan sus credenciales y su pertenencia a la cuenta, y se cierran las conexiones Remote activas.

## Preguntas frecuentes

**¿Necesito una IP pública o redirigir puertos?**

No. El host inicia la conexión con el servidor sin exponer puertos a internet.

**¿Puede el servidor ver el contenido de mis sesiones?**

No. El servidor retransmite datos cifrados. Solo ve los metadatos de control necesarios para autorizar el acceso, comprobar la disponibilidad, elegir rutas y limitar la frecuencia de solicitudes, como la cuenta asociada al dispositivo, el estado y la hora de conexión y el `connectionId`. No puede leer solicitudes, conversaciones, entradas ni salidas de herramientas, rutas de espacios de trabajo ni vistas previas de archivos.

**¿Qué equipos pueden actuar como host?**

Puedes usar una instancia de Harness en Windows, macOS, Linux o incluso en DSH Go. Instala el plugin Remote e inicia sesión.

**¿Cuántos dispositivos pueden conectarse a la vez al mismo host?**

Actualmente no hay un límite establecido. Las llamadas RPC y los flujos de datos de cada conexión permanecen aislados.

**¿Qué versiones de Harness son compatibles?**

La versión de referencia es `dsh-v0.2.3-alpha.4`. Las versiones `dsh-v0.2.1-rc.5` y `0.2.0` rc.2 y rc.1 siguen siendo compatibles con el mismo transporte oficial. Consulta la [guía de compatibilidad](compatibility.md).

El plugin del host, el cliente Remote incluido y la aplicación Android ya no admiten ApiProxy de Harness `0.1.1-rc.2`. Usa un host con el transporte oficial Typert Remote.

Si un host antiguo solo ofrece ApiProxy o no admite la detección de capacidades, se rechaza la conexión sin recurrir al protocolo anterior.

Codex y ACP mantienen planos de datos independientes. Desktop usa Typert para representar las sesiones en memoria.

**¿Por qué se necesita root para instalar en Linux?**

El script de instalación configura un servicio del sistema con systemd. El host, las herramientas del agente y la terminal remota se ejecutan con privilegios de root. Limita el acceso a cuentas de confianza.

**¿Puedo instalar la aplicación directamente en iOS?**

Por ahora solo está disponible en la beta privada de TestFlight. Consulta la [incidencia n.º 20](https://github.com/liguobao/ds-harness-remote/issues/20).

**¿En qué se diferencia Remote de frp, los túneles de red y el escritorio remoto?**

En la redirección de puertos mediante un servidor TCP, todo el tráfico pasa por ese servidor y queda limitado por su ancho de banda.

Remote prueba cuatro rutas en orden para favorecer la conexión P2P directa incluso en redes complejas.

El escritorio remoto captura toda la pantalla y la reproduce en el cliente. Esto consume recursos de procesamiento y ancho de banda tanto de subida como de bajada.

Remote cifra y transmite solo los mensajes que necesita la interfaz nativa de sesión de Harness. No ofrece control del escritorio ni RPC genérico para herramientas. El host conserva la gestión de permisos y aprobaciones.

Según tus necesidades, también puedes valorar Tailscale, CF TURN o UU Remote.

## Plugins recomendados

### Intelligent UI

[Intelligent UI](https://github.com/dreamfarer-space/deepseek-harness-intelligent-ui) permite que el modelo responda con tarjetas, tablas, gráficos y formularios.
El cliente Android los muestra de forma nativa. En **Plugins → Integración con Remote** puedes activar o desactivar el plugin y cambiar sus ajustes en tiempo real.

### [Fei2411/DS-Bot](https://github.com/Fei2411/DS-Bot)

DS Bot convierte DeepSeek Harness (DSH) en un bot. Puedes crear tus propios bots, conversar con ellos y trabajar juntos.

### [AkaraChen/Agent Share](https://github.com/AkaraChen/agent-share)

Desde tu espacio de trabajo local de DSH puedes usar agentes como Codex, DSH y Claude Code que se ejecutan en otro equipo, incluso en el de un amigo.

## Documentación

- [Guía del plugin](../packages/plugin/README.md)
- [Guía de instalación](installation.md)
- [Detalles técnicos de Codex Remote](codex-remote.md)
- [ACP Remote y adaptadores de agentes](acp-remote.md)
- [Índice de documentación](README.md)
- [Guía de contribución](../.github/CONTRIBUTING.md) ([中文](CONTRIBUTING.zh.md))
- [Cifrado de extremo a extremo](end-to-end-encryption.md)
- [Red y transporte](network.md)
- [Protocolo de Remote](protocol.md)
- [Progreso y hoja de ruta](TODO.md)
- [Registro de cambios](CHANGELOG.md)
- [Privacidad](PRIVACY.md)
- [Guía de Android](../apps/android/README.md)

## Proyectos y comunidades

- [DSH Go](https://github.com/ccch1mneyyy/dsh-go) — Lleva DeepSeek Harness en el bolsillo. Ejecútalo en el móvil o controla tu ordenador. Compatible con Remote.
- [Agent Share](https://github.com/AkaraChen/agent-share) — Usa Claude Code o Codex de otro equipo desde tu espacio de trabajo local de DSH.
- [DSH Grind](https://github.com/SenmuuuuW/dsh-Grind) — Plugin educativo con IA para DeepSeek Harness. Sube material de estudio, sigue explicaciones en la pizarra y practica durante la clase.
- [akazwz/hostc](https://github.com/akazwz/hostc) — Un solo comando da a tu servidor de desarrollo una URL HTTPS pública con WebSockets y recarga en caliente. Funciona en Cloudflare Workers, gratis y sin cuenta.
- [Comunidad LINUX DO](https://linux.do/)

## Evolución de las estrellas en GitHub

<a href="https://www.star-history.com/?repos=liguobao%2Fds-harness-remote&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
   <img alt="Gráfico de estrellas" src="https://api.star-history.com/chart?repos=liguobao/ds-harness-remote&type=date&legend=top-left" />
 </picture>
</a>

## Colaboradores

La comunidad de código abierto desarrolla y mantiene `ds-harness-remote`. El proyecto crece con cada persona que lo usa, lo prueba, mejora la documentación o comparte ideas.

Puedes participar sea cual sea tu experiencia técnica.

- **Incidencias.** Abre una incidencia si detectas un problema, tienes una idea o quieres proponer una mejora de uso.
- **Documentación y traducción.** Mejora las guías, aclara explicaciones y ayuda a mantener las traducciones al día.
- **Pruebas.** Prueba Desktop, Web o Android en tu entorno y comparte los resultados.
- **Código y revisión.** Elige una tarea pendiente, corrige un error, implementa una función o revisa las solicitudes de cambios de la comunidad.

Antes de empezar, consulta la [guía de contribución](../.github/CONTRIBUTING.md) ([中文](CONTRIBUTING.zh.md)) para preparar el entorno de desarrollo, ejecutar las comprobaciones y enviar una solicitud de cambios.

<p align="center">
  <a href="https://github.com/liguobao/ds-harness-remote/graphs/contributors">
    <img src="https://contrib.rocks/image?repo=liguobao/ds-harness-remote&max=100" alt="Colaboradores del proyecto" />
  </a>
</p>

<p align="center">
  <em>¡Gracias a todas las personas que hacen que este proyecto mejore!</em>
</p>

## Diagnóstico de conexión

**Android.** Reproduce el problema, abre **Ajustes → Diagnóstico → Exportar registro de conexión** y elige una carpeta para guardar el archivo `.txt`. El registro conserva las últimas 500 entradas de diagnóstico desde que se inició el proceso de la aplicación. Se borra al reiniciar la aplicación y no incluye credenciales ni contenido de sesiones.

**Host.** En **Plugins → Ajustes de Remote**, activa el registro de depuración (Debug). El cambio se aplica al instante y se guarda. Desactívalo al terminar para volver al nivel `info`. En Desktop, busca el prefijo `[ds-harness-remote]` en `desktop.log`. Para configurarlo manualmente, usa `logLevel: debug`.

## Estado del proyecto y marcas comerciales

Este proyecto comunitario es independiente. No es un producto oficial de DeepSeek. DeepSeek y los nombres y marcas relacionados pertenecen a sus respectivos titulares.

## Licencia

[MIT](../packages/plugin/LICENSE)
