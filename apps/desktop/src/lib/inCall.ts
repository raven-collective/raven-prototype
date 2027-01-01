// Whether this device is in a call, for what has to give way to one. Kept apart from both
// call hosts, because the browser and the Android app each have their own.

let active = false;
export const inCall = () => active;
export const setInCall = (next: boolean) => { active = next; };
