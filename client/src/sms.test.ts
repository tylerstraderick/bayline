import { describe, expect, it } from 'vitest';
import { normaliseMobile, smsSegments } from '../../shared/domain';

describe('normaliseMobile', () => {
  it('turns UK formats into E.164', () => {
    expect(normaliseMobile('07700 900123')).toBe('+447700900123');
    expect(normaliseMobile('+44 (0)7700 900123'.replace('(0)', ''))).toBe('+447700900123');
    expect(normaliseMobile('447700900123')).toBe('+447700900123');
    expect(normaliseMobile('00447700900123')).toBe('+447700900123');
    expect(normaliseMobile('+353 85 123 4567')).toBe('+353851234567');
  });

  it('rejects things that are not phone numbers', () => {
    expect(normaliseMobile('12')).toBeNull();
    expect(normaliseMobile('')).toBeNull();
    expect(normaliseMobile(null)).toBeNull();
    expect(normaliseMobile('call the office')).toBeNull();
  });
});

describe('smsSegments', () => {
  it('counts GSM-7 messages in 160 / 153 character parts', () => {
    expect(smsSegments('')).toMatchObject({ segments: 0, encoding: 'GSM-7' });
    expect(smsSegments('Your car is ready for collection.')).toMatchObject({ segments: 1, encoding: 'GSM-7' });
    expect(smsSegments('x'.repeat(160)).segments).toBe(1);
    expect(smsSegments('x'.repeat(161)).segments).toBe(2);
    expect(smsSegments('x'.repeat(306)).segments).toBe(2);
    expect(smsSegments('x'.repeat(307)).segments).toBe(3);
  });

  it('counts extension characters (€ [ ] \\ etc.) as two', () => {
    expect(smsSegments('€').length).toBe(2);
    expect(smsSegments('a\\b').length).toBe(4);
    expect(smsSegments('£5').length).toBe(2); // £ is in the basic set
    const plain = "Alex's car, (VW) @ 9:30? Yes! #1 & \"done\"\n";
    expect(smsSegments(plain)).toMatchObject({ encoding: 'GSM-7', length: plain.length });
  });

  it('switches to UCS-2 (70 / 67) for emoji and characters outside GSM', () => {
    expect(smsSegments('Ready 🚗')).toMatchObject({ segments: 1, encoding: 'UCS-2' });
    expect(smsSegments('It’s ready')).toMatchObject({ encoding: 'UCS-2' }); // curly apostrophe
    expect(smsSegments('x'.repeat(70) + '’').segments).toBe(2);
  });
});
