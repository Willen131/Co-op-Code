package dev.coopcode.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.net.URI;
import org.junit.Test;

public class PairingLinkTest {
  @Test
  public void acceptsTheDesktopQrFormat() {
    URI uri = Desktop.pairing("  https://pc.my-tailnet.ts.net/pair#token=abc123  ");
    assertEquals("pc.my-tailnet.ts.net", uri.getHost());
    assertEquals("token=abc123", uri.getRawFragment());
  }

  @Test
  public void rejectsLinksOutsideTheMobilePairingRoute() {
    for (String link :
        new String[] {
          "http://pc.tail.ts.net/pair#token=test",
              "https://pc.tail.ts.net.other.example/pair#token=test",
          "https://pc.tail.ts.net@other.example/pair#token=test",
              "https://pc.tail.ts.net:8443/pair#token=test",
          "https://pc.tail.ts.net/pair?token=test", "https://pc.tail.ts.net/files#token=test",
          "https://pc.tail.ts.net/pair#token=",
              "https://pc.tail.ts.net/pair#token=a&redirect=elsewhere"
        }) assertThrows(link, IllegalArgumentException.class, () -> Desktop.pairing(link));
  }
}
