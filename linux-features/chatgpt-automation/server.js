"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const {MAX_REQUEST, BridgeError, parseRequest, encodeResponse} = require("./protocol.js");

// Временный каталог отдельного экземпляра. Не удаляем чужие сокеты,
// не используем общедоступный /tmp и не запускаем TCP listener.
async function privateDirectory(root) {
  if (process.platform !== "linux" || typeof process.getuid !== "function" ||
      typeof root !== "string" || !path.isAbsolute(root)) throw Error("INVALID_RUNTIME_DIR");
  const st = await fs.lstat(root);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700 ||
      await fs.realpath(root) !== root) throw Error("UNSAFE_RUNTIME_DIR");
  const dir = await fs.mkdtemp(path.join(root,"cg-auto-"));
  await fs.chmod(dir,0o700);
  return dir;
}

async function startServer({ runtimeDir = process.env.XDG_RUNTIME_DIR, dispatcher,
  enabled = false, timeoutMs = 10000, maxConnections = 16 } = {}) {
  if (enabled !== true) throw Error("BRIDGE_DISABLED");
  if (typeof dispatcher?.dispatch !== "function" ||
      !Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 60000 ||
      !Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 32)
    throw Error("INVALID_SERVER_OPTIONS");

  const dir = await privateDirectory(runtimeDir);
  const socketPath = path.join(dir,"bridge.sock");
  const tokenPath = path.join(dir,"token");
  const token = crypto.randomBytes(32).toString("hex");
  const sockets = new Set();
  let accepting = false, closing = null;
  const server = net.createServer({allowHalfOpen:true}, socket => {
    if (!accepting || sockets.size >= maxConnections) {socket.destroy();return;}
    sockets.add(socket);
    const controller = new AbortController();
    let pending = Buffer.alloc(0), dispatched = false, finished = false, id = null, drainTimer;
    const timer = setTimeout(() => {
      controller.abort();
      finish(null,new BridgeError("TIMEOUT"));
    },timeoutMs);
    function finish(result,error) {
      if(finished)return;
      finished=true;clearTimeout(timer);
      socket.end(encodeResponse(id,result,error));
      // Ограничиваем и время ожидания чтения ответа клиентом.
      drainTimer=setTimeout(()=>socket.destroy(),1000);
    }
    socket.on("error",()=>{controller.abort();socket.destroy();});
    socket.on("close",()=>{clearTimeout(timer);clearTimeout(drainTimer);controller.abort();sockets.delete(socket);});
    socket.on("end",()=>{
      if(!dispatched){controller.abort();finish(null,new BridgeError("INVALID_REQUEST"));}
    });
    socket.on("data",chunk=>{
      if(finished)return;
      if(dispatched){controller.abort();socket.destroy();return;}
      if(pending.length+chunk.length>MAX_REQUEST+1){finish(null,new BridgeError("INVALID_REQUEST"));return;}
      pending=Buffer.concat([pending,chunk]);
      const end=pending.indexOf(10);
      if(end<0)return;
      if(end!==pending.length-1){finish(null,new BridgeError("INVALID_REQUEST"));return;}
      dispatched=true;
      let request;
      try {request=parseRequest(pending.subarray(0,end),token);id=request.id;}
      catch(error){finish(null,error);return;}
      pending=Buffer.alloc(0);
      Promise.resolve().then(()=>dispatcher.dispatch(request,controller.signal))
        .then(result=>finish(result),error=>finish(null,error));
    });
  });
  // Ошибка listener не должна стать необработанным событием в main.
  server.on("error",()=>{accepting=false;for(const socket of sockets)socket.destroy();});

  async function close() {
    if(closing)return closing;
    accepting=false;
    closing=(async()=>{
      for(const socket of sockets)socket.destroy();
      if(server.listening)await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
      // Каталог создан этим экземпляром, удаления произвольных путей нет.
      await fs.rm(dir,{recursive:true,force:true});
    })();
    return closing;
  }

  try {
    if(Buffer.byteLength(socketPath)>107)throw Error("SOCKET_PATH_TOO_LONG");
    await fs.writeFile(tokenPath,token+"\n",{mode:0o600,flag:"wx"});
    await new Promise((resolve,reject)=>{
      server.once("error",reject);
      server.listen(socketPath,()=>{server.removeListener("error",reject);resolve();});
    });
    await fs.chmod(socketPath,0o600);
    accepting=true;
    return {socketPath,tokenPath,close};
  }catch(error){await close();throw error;}
}

module.exports={startServer};
