import { getSiteSettings, getPageSection } from "../../src/lib/wix-cms.ts";
import { getFeaturedStoreProducts, getStorefrontProducts, getStoreProductBySlug } from "../../src/lib/square-store.ts";
import { getEvents, getEventBySlug } from "../../src/lib/wix-events.ts";
import { createWixReadCache, wixUnavailableResponse } from "../../src/lib/wix-read-cache.ts";
import { GET as sitemap } from "../../src/pages/sitemap.xml.ts";
import { GET as llmsIndex } from "../../src/pages/llms.txt.ts";
import { GET as fullFeed } from "../../src/pages/llms-full.txt.ts";
import { POST as contact } from "../../src/pages/api/contact.ts";
import { POST as checkout } from "../../src/pages/api/checkout.ts";
import { GET as cartDetails } from "../../src/pages/api/cart.ts";
const read = createWixReadCache();
let cmsDelay = 0;
let productDelay = 0;
let eventDeleted = false;
let eventDelay = 0, malformedEvents = false, failedCatalog = false, failedInventory = false, erroredCatalog = false, malformedCatalog = false, emptyCatalog = false, arrayCatalog = false, malformedInventory = false;
let cmsTitle = "Verified CMS title";
let clockOffset = 0;
const nativeNow = Date.now;
Date.now = () => nativeNow() + clockOffset;
const calls: Record<string, number> = {};
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname !== "www.wixapis.com" && url.hostname !== "connect.squareup.com") throw new Error("Fixture forbids external requests");
  calls[url.pathname] = (calls[url.pathname] ?? 0) + 1;
  if (url.pathname.includes("/submissions")) return Response.json({ submission: { id: "fixture" } });
  if (url.pathname === "/v2/online-checkout/payment-links") return Response.json({ payment_link: { url: "https://square.link/u/fixture" } });
  if (url.pathname === "/v2/catalog/search") {
    if (productDelay) await new Promise(resolve => setTimeout(resolve, productDelay));
    if (failedCatalog) return Response.json({errors:[{code:"INTERNAL_SERVER_ERROR"}]},{status:500});
    // A success status with an error body must not replace the catalog.
    if (erroredCatalog) return Response.json({errors:[{code:"INTERNAL_SERVER_ERROR"}]});
    if (malformedCatalog) return Response.json({objects:"unavailable"});
    if (emptyCatalog) return new Response("", {status:200});
    if (arrayCatalog) return Response.json([]);
    const variation = (id: string, item: string, amount: number, extra = {}) => ({type:"ITEM_VARIATION",id,present_at_all_locations:true,item_variation_data:{item_id:item,name:id,pricing_type:"FIXED_PRICING",price_money:{amount,currency:"USD"},track_inventory:true,...extra}});
    return Response.json({
      objects: [
        // A draft with the same name but no image. It sorts first by ID and
        // must not take the live product's plain URL.
        {type:"ITEM",id:"aaa-draft",present_at_all_locations:true,item_data:{name:"Fixture product",variations:[variation("draft-variation","aaa-draft",900)]}},
        {type:"ITEM",id:"fixture-product",present_at_all_locations:true,item_data:{name:"Fixture product",image_ids:["fixture-image"],categories:[{id:"fixture-collection"}],variations:[variation("fixture-variation","fixture-product",1200)]}},
        // Internal name plus a customer-facing name. The $10 option is sold
        // out, and the $5 option switches to variable pricing at this location.
        {type:"ITEM",id:"fixture-scarf",present_at_all_locations:true,item_data:{name:"SCARF #001",buyer_facing_name:"Fixture Scarf",image_ids:["fixture-image"],categories:[{id:"fixture-collection"}],variations:[
          variation("scarf-cheap","fixture-scarf",1000),
          variation("scarf-dear","fixture-scarf",2000),
          variation("scarf-variable","fixture-scarf",500,{location_overrides:[{location_id:"fixture-location",pricing_type:"VARIABLE_PRICING"}]}),
          // Not for sale online: its image must stay out of the gallery.
          variation("scarf-hidden","fixture-scarf",9900,{sellable:false,image_ids:["hidden-image"]}),
          // Untracked stock: only the 100-unit cap limits checkout.
          variation("scarf-untracked","fixture-scarf",3000,{track_inventory:false}),
        ]}},
        {type:"CATEGORY",id:"fixture-collection",category_data:{name:"Fixture category"}},
      ],
      related_objects: [
        {type:"IMAGE",id:"fixture-image",image_data:{url:"https://items-images-production.s3.us-west-2.amazonaws.com/fixture.jpg"}},
        {type:"IMAGE",id:"hidden-image",image_data:{url:"https://items-images-production.s3.us-west-2.amazonaws.com/hidden.jpg"}},
      ],
    });
  }
  if (url.pathname === "/v2/inventory/counts/batch-retrieve") {
    if (failedInventory) return Response.json({errors:[{code:"INTERNAL_SERVER_ERROR"}]},{status:500});
    if (malformedInventory) return Response.json({counts:"unavailable"});
    return Response.json({counts:[
      {catalog_object_id:"fixture-variation",location_id:"fixture-location",state:"IN_STOCK",quantity:"5"},
      // A repeated record must not add to the stock.
      {catalog_object_id:"fixture-variation",location_id:"fixture-location",state:"IN_STOCK",quantity:"5"},
      {catalog_object_id:"scarf-hidden",location_id:"fixture-location",state:"IN_STOCK",quantity:"3"},
      // A fractional count below one unit is sold out.
      {catalog_object_id:"scarf-cheap",location_id:"fixture-location",state:"IN_STOCK",quantity:"0.5"},
      {catalog_object_id:"scarf-dear",location_id:"fixture-location",state:"IN_STOCK",quantity:"4"},
      // Another location's stock must not count toward this location.
      {catalog_object_id:"scarf-dear",location_id:"other-location",state:"IN_STOCK",quantity:"50"},
    ]});
  }
  if (url.pathname.includes("items/query")) {
    if (cmsDelay) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, cmsDelay);
      request.signal.addEventListener("abort", () => { clearTimeout(timer); reject(request.signal.reason); }, { once: true });
    });
    return Response.json({dataItems: [{id:"fixture", data:{siteName: "Primary Wix fixture", pageKey:"home", sectionKey:"hero", isPublished:true, title:cmsTitle}}], pagingMetadata:{count:1,total:1,offset:0}});
  }
  if (url.pathname.includes("events")) {
    if (eventDelay) await new Promise(resolve => setTimeout(resolve, eventDelay));
    if (malformedEvents) return Response.json({events:{}});
    const body = await request.json() as { query?: { filter?: { slug?: unknown } } };
    const events = body.query?.filter?.slug && !eventDeleted ? [{ id: "fixture-event", slug: "fixture-event", title: "Fixture event", status: "UPCOMING", dateAndTimeSettings: { startDate: "2027-01-01T12:00:00Z" } }] : [];
    return Response.json({events});
  }
  throw new Error("Unhandled fixture API " + url.pathname);
};
export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/contact" || url.pathname === "/api/checkout") {
      const handler = url.pathname === "/api/contact" ? contact : checkout;
      return handler({ request, redirect: (location, status) => new Response(null, {status, headers: {Location: location}}) } as Parameters<typeof handler>[0]);
    }
    if (url.pathname === "/configure") { cmsDelay = Number(url.searchParams.get("delay") || 0); productDelay = Number(url.searchParams.get("productDelay") || 0); eventDelay = Number(url.searchParams.get("eventDelay") || 0); malformedEvents = url.searchParams.has("malformedEvents"); failedCatalog = url.searchParams.has("failedCatalog"); failedInventory = url.searchParams.has("failedInventory"); erroredCatalog = url.searchParams.has("erroredCatalog"); malformedCatalog = url.searchParams.has("malformedCatalog"); emptyCatalog = url.searchParams.has("emptyCatalog"); arrayCatalog = url.searchParams.has("arrayCatalog"); malformedInventory = url.searchParams.has("malformedInventory"); eventDeleted = url.searchParams.get("eventDeleted") === "true"; cmsTitle = url.searchParams.get("title") || cmsTitle; clockOffset += Number(url.searchParams.get("advance") || 0); return Response.json({cmsDelay,cmsTitle,clockOffset}); }
    if (url.pathname === "/api/cart") return cartDetails({ url } as Parameters<typeof cartDetails>[0]);
    if (url.pathname === "/sitemap.xml" || url.pathname === "/llms.txt" || url.pathname === "/llms-full.txt") {
      const handler = url.pathname === "/sitemap.xml" ? sitemap : url.pathname === "/llms.txt" ? llmsIndex : fullFeed;
      return handler({ url } as Parameters<typeof handler>[0]);
    }
    if (url.pathname === "/product") {
      return getStoreProductBySlug(url.searchParams.get("slug") || "fixture-product").then(Response.json).catch(wixUnavailableResponse);
    }
    if (url.pathname === "/event") return getEventBySlug(url.searchParams.get("slug") || "fixture-event").then(Response.json).catch(wixUnavailableResponse);
    if (url.pathname === "/stats") return Response.json(calls);
    if (url.pathname === "/cms") {
      const started = Date.now();
      const [settings, section] = await Promise.all([getSiteSettings(), getPageSection("home", "hero")]);
      return Response.json({elapsed: Date.now()-started, settings, section});
    }
    if (url.pathname === "/catalog") {
      const [home, shop, events] = await Promise.all([getFeaturedStoreProducts(), getStorefrontProducts(), getEvents()]);
      return Response.json({home,shop,events,calls});
    }
    if (url.pathname === "/slow") {
      const key = url.searchParams.get("key") || "slow";
      const started = Date.now();
      const value = await read(key, async () => { await new Promise(resolve => setTimeout(resolve, 5000)); return "late primary source"; }).catch(() => "page fallback");
      return Response.json({value,elapsed: Date.now()-started});
    }
    return Response.json({next:true,calls});
  }
};
