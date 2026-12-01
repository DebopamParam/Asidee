// Relays LISTEN_HOST:LISTEN_PORT to TARGET_HOST:TARGET_PORT, so the Asidee daemon can reach a Tart VM that macOS's
// Local Network privacy would otherwise block it from dialing directly.
import net from "node:net"
const [listenHost, listenPort, targetHost, targetPort] = process.argv.slice(2)
net.createServer((client) => {
  const upstream = net.connect(Number(targetPort), targetHost)
  client.pipe(upstream).pipe(client)
  const end = () => { client.destroy(); upstream.destroy() }
  client.on("error", end); upstream.on("error", end); client.on("close", end); upstream.on("close", end)
}).listen(Number(listenPort), listenHost, () => console.log(`relaying ${listenHost}:${listenPort} -> ${targetHost}:${targetPort}`))
