// Test-only: weekday/hour rules see Tuesday noon, so the approved Thursday–Friday grace
// window and Thursday jobs do not make results depend on the day the suite runs.
const F=Intl.DateTimeFormat;
class Fixed extends F{constructor(l,o){super(l,o);this.o=o;}formatToParts(d){const p=super.formatToParts(d);return this.o?.weekday?p.map(x=>x.type==='weekday'?{...x,value:'Tue'}:x.type==='hour'?{...x,value:'12'}:x):p;}}
Intl.DateTimeFormat=Fixed;
