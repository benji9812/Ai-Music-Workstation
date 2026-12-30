// Local browser acceptance of the panel layout. All HTTP is intercepted and
// authentication is a disposable synthetic session. No real account or media.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.AIMW_PLAYWRIGHT_MODULE || "playwright-core");
const dist = path.resolve(__dirname, "../../../AiMusicWorkstation.Web/dist");
const origin = "https://aimw.local.test";
const isolated = "https://oogttovmbltsdoysfqun.supabase.co";
const titles = ["Library","Chords / Scale","Import / Now Playing","Tempo","Time Signature","Key",
  "Playback Controls","Lyrics","Stem Mixer","Transport","Song Structure"];

async function run() {
  assert.ok(fs.readdirSync(path.join(dist,"assets")).some(file => file.endsWith(".js") &&
    fs.readFileSync(path.join(dist,"assets",file),"utf8").includes("synthetic-browser-fixture")));
  const browser = await chromium.launch({ ...(process.env.AIMW_CHROMIUM_PATH
    ? {executablePath:process.env.AIMW_CHROMIUM_PATH} : {channel:"chrome"}), headless:true,
    args:["--disable-background-networking","--disable-sync"] });
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1000},serviceWorkers:"block"});
    const errors=[];
    page.on("pageerror",error=>errors.push(error.name));
    await page.addInitScript(() => localStorage.setItem("sb-oogttovmbltsdoysfqun-auth-token",JSON.stringify({
      access_token:"synthetic-local-only",refresh_token:"local-fixture",token_type:"bearer",
      expires_in:3600,expires_at:Math.floor(Date.now()/1000)+3600,
      user:{id:"11111111-1111-1111-1111-111111111111",email:"synthetic@example.test",app_metadata:{},user_metadata:{}},
    })));
    await page.route("**/*",route=>{
      const url=new URL(route.request().url());
      if(url.origin===origin){
        if(url.pathname==="/"||url.pathname==="/app"||url.pathname==="/landing")
          return route.fulfill({path:path.join(dist,"index.html")});
        if(/^\/assets\/[a-zA-Z0-9._-]+$/.test(url.pathname))
          return route.fulfill({path:path.join(dist,url.pathname)});
        return route.fulfill({status:204});
      }
      if(url.origin===isolated){
        const headers={"access-control-allow-origin":origin,"access-control-allow-headers":"*",
          "access-control-allow-methods":"GET,POST,OPTIONS"};
        if(route.request().method()==="OPTIONS") return route.fulfill({status:204,headers});
        if(url.pathname.endsWith("/library-list")) return route.fulfill({json:[],headers});
      }
      return route.abort();
    });
    await page.goto(origin+"/app");
    const toggle=(verb,title)=>page.getByRole("button",{name:verb+" "+title,exact:true});
    await toggle("Minimize","Library").waitFor();
    assert.equal(await page.getByRole("button",{name:"Lyrics only",exact:true}).count(),0);
    for(const viewport of [{width:1600,height:1000},{width:390,height:844}]){
      await page.setViewportSize(viewport);
      for(const title of titles){
        // Native DOM button activation is used here to check React semantics
        // independently of the temporary runner's mouse/keyboard input backend.
        await toggle("Minimize",title).evaluate(button=>button.click());
        const result=await toggle("Maximize",title).evaluate(button=>({
          hidden:document.getElementById(button.getAttribute("aria-controls")).hidden,
          height:button.closest("section").getBoundingClientRect().height,
          right:Math.abs(button.getBoundingClientRect().right-button.parentElement.getBoundingClientRect().right),
          expanded:button.getAttribute("aria-expanded"),
        }));
        assert.ok(result.hidden&&result.height<60&&result.right<1&&result.expanded==="false",
          JSON.stringify({title,viewport,result}));
      }
      if(process.env.AIMW_SCREENSHOT_DIR){
        fs.mkdirSync(process.env.AIMW_SCREENSHOT_DIR,{recursive:true});
        await page.screenshot({path:path.join(process.env.AIMW_SCREENSHOT_DIR,`collapsed-${viewport.width}.png`),fullPage:true});
      }
      for(const title of titles){
        await toggle("Maximize",title).evaluate(button=>button.click());
        assert.equal(await toggle("Minimize",title).getAttribute("aria-expanded"),"true");
      }
    }
    assert.deepEqual(errors,[]);
    console.log("PASS: 11 uniform upper-right panel disclosures, collapse and restore on desktop and phone width.");
  } finally { await browser.close(); }
}
run().catch(error=>{console.error("Panel browser contract failed:", error.name, error.message, error.stack?.split("\n").find(line=>line.includes("panel-browser-smoke")));process.exitCode=1;});
