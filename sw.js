/* JoYa shell offline. captura por código y producto predictivo v15; conserva datos locales. */
const CACHE='joya-shell-offline-v1';
self.addEventListener('install',event=>{
  event.waitUntil((async()=>{
    const response=await fetch('/',{cache:'reload'});
    if(!response.ok||!response.headers.get('content-type')?.includes('text/html'))throw Error('No se pudo preparar JoYa.');
    const cache=await caches.open(CACHE);
    await cache.put('/',response);
    await self.skipWaiting();
  })());
});
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url);
  if(event.request.method!=='GET'||url.origin!==self.location.origin||event.request.mode!=='navigate'||!['/','/index.html'].includes(url.pathname))return;
  event.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    const fallback=await cache.match('/');
    let timer;
    const controller=new AbortController();
    try{
      const response=await Promise.race([fetch(event.request,{signal:controller.signal,cache:'no-store'}),new Promise((resolve,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('Sin conexión'));},6000);})]);
      if(response.ok&&response.headers.get('content-type')?.includes('text/html')){
        await cache.put('/',response.clone());return response;
      }
      return fallback||response;
    }catch(e){return fallback||new Response('Abre JoYa con internet para preparar la tablet.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8'}});}
    finally{clearTimeout(timer);}
  })());
});
