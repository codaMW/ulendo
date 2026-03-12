/**
 * btcmap.ts — Real BTCMap API integration
 * Fetches all Bitcoin-accepting businesses in Malawi
 * Opens Google Maps for directions
 */

export interface BTCMapBusiness {
  id: string;
  name: string;
  category: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  acceptsLightning: boolean;
  acceptsOnchain: boolean;
  openingHours?: string;
  phone?: string;
  website?: string;
  osmUrl: string;
  googleMapsUrl: string;
}

// Malawi bounding box
const MALAWI_BOUNDS = {
  minLat: -17.135,
  maxLat: -9.367,
  minLng: 32.674,
  maxLng: 35.916,
};

function isInMalawi(lat: number, lng: number): boolean {
  return (
    lat >= MALAWI_BOUNDS.minLat &&
    lat <= MALAWI_BOUNDS.maxLat &&
    lng >= MALAWI_BOUNDS.minLng &&
    lng <= MALAWI_BOUNDS.maxLng
  );
}

function guessCategory(tags: Record<string, string>): string {
  const amenity = tags["amenity"] ?? "";
  const shop = tags["shop"] ?? "";
  const tourism = tags["tourism"] ?? "";
  const office = tags["office"] ?? "";

  if (["restaurant", "cafe", "bar", "pub", "fast_food", "food_court"].includes(amenity)) return "Restaurant & Bar";
  if (["hotel", "hostel", "guest_house", "motel"].includes(tourism)) return "Accommodation";
  if (tourism === "attraction" || tourism === "museum") return "Attraction";
  if (amenity === "bank" || amenity === "atm" || office === "financial") return "Finance";
  if (shop) return "Shop";
  if (amenity === "fuel") return "Fuel Station";
  return "Business";
}

function parseElement(el: any): BTCMapBusiness | null {
  try {
    const osm = el.osm_json;
    if (!osm) return null;

    const tags: Record<string, string> = osm.tags ?? {};

    // Get coordinates
    let lat: number, lng: number;
    if (osm.type === "node") {
      lat = osm.lat;
      lng = osm.lon;
    } else if (osm.bounds) {
      lat = (osm.bounds.minlat + osm.bounds.maxlat) / 2;
      lng = (osm.bounds.minlon + osm.bounds.maxlon) / 2;
    } else if (osm.center) {
      lat = osm.center.lat;
      lng = osm.center.lon;
    } else {
      return null;
    }

    // Filter to Malawi only
    const countryCode = tags["addr:country"] ?? tags["country"] ?? "";
    const inMalawi = isInMalawi(lat, lng) || countryCode === "MW";
    if (!inMalawi) return null;

    const name = tags["name"] ?? tags["brand"] ?? "Unnamed Business";
    if (name === "Unnamed Business" && !tags["amenity"] && !tags["shop"]) return null;

    const city = tags["addr:city"] ?? tags["addr:town"] ?? tags["addr:village"] ?? "Malawi";
    const street = tags["addr:street"] ?? "";
    const houseNumber = tags["addr:housenumber"] ?? "";
    const address = [houseNumber, street, city].filter(Boolean).join(", ");

    return {
      id: el.id,
      name,
      category: guessCategory(tags),
      address: address || city,
      city,
      lat,
      lng,
      acceptsLightning:
        tags["payment:lightning"] === "yes" ||
        tags["payment:lightning_contactless"] === "yes",
      acceptsOnchain: tags["payment:bitcoin"] === "yes",
      openingHours: tags["opening_hours"],
      phone: tags["phone"] ?? tags["contact:phone"],
      website: tags["website"] ?? tags["contact:website"],
      osmUrl: `https://www.openstreetmap.org/${osm.type}/${osm.id}`,
      googleMapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`,
    };
  } catch {
    return null;
  }
}

/**
 * Fetch all Bitcoin-accepting businesses in Malawi from BTCMap API.
 */
export async function fetchMalawiBitcoinBusinesses(): Promise<BTCMapBusiness[]> {
  // BTCMap v2 elements — fetch with offset pagination
  const allBusinesses: BTCMapBusiness[] = [];
  let offset = 0;
  const limit = 1000;
  let keepFetching = true;

  while (keepFetching) {
    const url = `https://api.btcmap.org/v2/elements?limit=${limit}&offset=${offset}`;
    const res = await fetch(url, {
      headers: { "Accept": "application/json" },
    });

    if (!res.ok) throw new Error(`BTCMap API error: ${res.status}`);

    const elements: any[] = await res.json();

    if (!elements || elements.length === 0) {
      keepFetching = false;
      break;
    }

    for (const el of elements) {
      const business = parseElement(el);
      if (business) allBusinesses.push(business);
    }

    // If we got fewer than limit, we've reached the end
    if (elements.length < limit) {
      keepFetching = false;
    } else {
      offset += limit;
    }

    // Safety: stop after 50k elements to avoid infinite loop
    if (offset > 50000) keepFetching = false;
  }

  return allBusinesses.sort((a, b) => {
    // Lightning-enabled first
    if (a.acceptsLightning && !b.acceptsLightning) return -1;
    if (!a.acceptsLightning && b.acceptsLightning) return 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Open Google Maps directions to a business.
 */
export function openDirections(business: BTCMapBusiness): void {
  window.open(business.googleMapsUrl, "_blank");
}

/**
 * Get BTCMap page for a business.
 */
export function getBTCMapUrl(businessId: string): string {
  return `https://btcmap.org/merchant/${businessId}`;
}