// The drawn picture on the Tracking Details banner, in ONE place: serviceKey -> { image, width, height }. Pure (no React, no native modules), so it can be unit-tested;
// the component maps an image name to the bundled file (assets/images/banner/<name>.png).
//
//   image         the file's name (assets/images/banner/<image>.png, bundled with the app: nothing is loaded from the network)
//   width/height  the drawing's own size (its aspect ratio). The ticket banner fits it, never stretched, inside the box it has: about 96 x 52 between the two cities,
//                 104 x 64 beside the title of a service without a route (components/tracking/TrackingBanner.js).
// A service that is not here has no picture: the banner is the blue background alone, with no placeholder.
const entry = (image, width, height) => Object.freeze({ image, width, height });

export const BANNER_IMAGES = Object.freeze({
  privatecharter: entry('banner-private-charter', 168, 63),
  commercialair: entry('banner-medical-escort', 170, 54),
  ground: entry('banner-ground-ambulance', 146, 74),
  hospital: entry('banner-hospital', 124, 98),
  homecare: entry('banner-home-healthcare', 132, 98),
  tele: entry('banner-teleconsultation', 104, 106),
  mortal: entry('banner-repatriation', 100, 106),
  marine: entry('banner-marine', 156, 72),
  medvalue: entry('banner-medical-travel', 104, 102),
  corporate: entry('banner-corporate', 100, 104),
});

// Older records can carry the generic "air" service; it is the Private Charter's plane, as everywhere else.
const ALIAS = { air: 'privatecharter' };

// The picture of a service, or null when it has none.
export function bannerImageFor(serviceKey) {
  if (typeof serviceKey !== 'string') return null;
  const key = ALIAS[serviceKey] || serviceKey;
  return Object.prototype.hasOwnProperty.call(BANNER_IMAGES, key) ? BANNER_IMAGES[key] : null;
}
