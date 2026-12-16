const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

const root=path.join(__dirname,'..');
const pages=['index.html','admin.html','captain.html','register.html'];
for(const page of pages){
  test(page+' uses AMMAN independent identity and loads the shared stylesheet',()=>{
    const html=fs.readFileSync(path.join(root,'public',page),'utf8');
    const links=[...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)];
    assert.equal(links.length,1,'each page loads exactly one stylesheet');
    assert.match(links[0][0],/\/assets\/ui\/amman-ui\.css\?v=\d+/);
    assert.doesNotMatch(html,/<style\b/i,'no inline style blocks: the design system owns the styling');
    assert.match(html,/\/assets\/ui\/amman-fx\.js\?v=\d+/);
    assert.ok(html.includes('class="amman-footer"'));
    assert.ok(html.includes('AMMAN DELIVERY'));
    const visible=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,'')
      .replace(/\bon\w+="[^"]*"/g,'');
    assert.doesNotMatch(visible,/Click\s*(?:<b>)?\s*Plus|TiGER|تايجر|كلك/i,'old visible branding should be absent');
    assert.doesNotMatch(visible,/GREEN-API متصل|Worker يعمل/,'connection badges must not pretend to be online');
  });
}
test('AMMAN design system keeps dedicated admin, captain, monitor and register layouts',()=>{
 const css=fs.readFileSync(path.join(root,'public/assets/ui/amman-ui.css'),'utf8');
 for(const selector of ['.ux-app','.ux-side','.ux-login','body.amman-admin','body.amman-captain','.reg-shell','.cap-tabs','@media(max-width:760px)','@font-face'])
   assert.ok(css.includes(selector),selector+' missing');
 for(const page of pages){
  const html=fs.readFileSync(path.join(root,'public',page),'utf8');
  for(const m of html.matchAll(/(?:src|href)="(\/assets\/[^"?]+)/g))
   assert.ok(fs.existsSync(path.join(root,'public',m[1])),page+' references missing '+m[1]);
 }
});
test('core accounting handlers and auth routes are retained',()=>{
 const source=fs.readFileSync(path.join(root,'src/server.js'),'utf8');
 for(const route of ["/api/admin/weekly/close","/api/admin/login","/api/captain-auth","/health"]){
   assert.ok(source.includes(route),'missing critical route: '+route);
 }
 assert.match(source,/AmmanDelivery\/1\.0/);
});
