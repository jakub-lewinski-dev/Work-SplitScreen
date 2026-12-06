const OT = require(require('path').join(__dirname,'..','client','ot.js'));
// Fuzz: 2 klientów, serwer, symulacja klienta zgodna z protokołem
function rnd(n){return Math.floor(Math.random()*n);}
function randEdit(t){const from=rnd(t.length+1);const to=Math.min(t.length,from+(Math.random()<0.5?0:rnd(4)));const text=Math.random()<0.6?'abcxyz'.slice(0,1+rnd(3)):'';return OT.applyOp(t,{from,to,text});}
let fails=0;
for(let iter=0;iter<3000;iter++){
  const server={content:'hello world',version:0,log:[]};
  const mk=()=>({base:server.content,ver:0,inflight:null,cur:server.content,queue:[]});
  const clients=[mk(),mk()];
  const net=[]; // zdarzenia: {to, type, ...}
  function flush(c,i){
    if(c.inflight||c.cur===c.base)return;
    const op=OT.diffOp(c.base,c.cur);c.inflight=op;
    net.push({kind:'toServer',from:i,baseVersion:c.ver,op});
  }
  function remote(c,msg){
    const s=c; const O=s.inflight; let R=msg.op;
    const pre=O?OT.applyOp(s.base,O):s.base;
    const L=OT.diffOp(pre,s.cur);
    s.base=OT.applyOp(s.base,R); s.ver=msg.version;
    if(O){const R1=OT.transformOp(R,O,false);s.inflight=OT.transformOp(O,R,true);R=R1;}
    const R2=L?OT.transformOp(R,L,false):R;
    s.cur=OT.applyOp(s.cur,R2);
  }
  for(let step=0;step<30;step++){
    const r=Math.random();
    if(r<0.4){const i=rnd(2);clients[i].cur=randEdit(clients[i].cur);flush(clients[i],i);}
    else if(net.length){
      const k=rnd(net.length); // zachowaj kolejność per-kanał: wybierz pierwszy zdarzenie danego kanału
      const ev=net[k];
      // kolejność FIFO per klient/kierunek
      const chan=e=>e.kind==='toServer'?'s'+e.from:'c'+e.to;
      const first=net.findIndex(e=>chan(e)===chan(ev));
      const e=net.splice(first,1)[0];
      if(e.kind==='toServer'){
        const missed=server.version-e.baseVersion; let op=e.op;
        for(const p of server.log.slice(server.log.length-missed))op=OT.transformOp(op,p,true);
        server.content=OT.applyOp(server.content,op);server.version++;server.log.push(op);
        net.push({kind:'toClient',to:1-e.from,type:'op',op,version:server.version});
        net.push({kind:'toClient',to:e.from,type:'ack',version:server.version});
      } else {
        const c=clients[e.to];
        if(e.type==='op')remote(c,e);
        else {c.base=OT.applyOp(c.base,c.inflight);c.ver=e.version;c.inflight=null;flush(c,e.to);}
      }
    }
  }
  // drenaż
  while(net.length){
    const e=net.shift();
    if(e.kind==='toServer'){
      const missed=server.version-e.baseVersion; let op=e.op;
      for(const p of server.log.slice(server.log.length-missed))op=OT.transformOp(op,p,true);
      server.content=OT.applyOp(server.content,op);server.version++;server.log.push(op);
      net.push({kind:'toClient',to:1-e.from,type:'op',op,version:server.version});
      net.push({kind:'toClient',to:e.from,type:'ack',version:server.version});
    } else {
      const c=clients[e.to];
      if(e.type==='op')remote(c,e);
      else {c.base=OT.applyOp(c.base,c.inflight);c.ver=e.version;c.inflight=null;flush(c,e.to);}
    }
  }
  if(!(clients[0].cur===server.content&&clients[1].cur===server.content)){fails++;if(fails<4)console.log('DIVERGE',JSON.stringify([server.content,clients[0].cur,clients[1].cur]));}
}
console.log('fails',fails,'/3000');
