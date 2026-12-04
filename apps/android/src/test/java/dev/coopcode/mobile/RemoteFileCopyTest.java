package dev.coopcode.mobile;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import org.junit.Test;

public class RemoteFileCopyTest {
  private Desktop.RemoteFile cached(byte[] bytes) throws IOException {
    Desktop host = new Desktop("https://pc.test.ts.net", "test");
    return host.new RemoteFile("project", "sample", bytes.length, null, bytes);
  }

  @Test
  public void reportsBytesAlreadyWrittenIncludingTheFinalPartialBlock() throws IOException {
    byte[] bytes = new byte[Desktop.BLOCK + 13];
    new Random(42).nextBytes(bytes);
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    List<Long> progress = new ArrayList<>();
    try (Desktop.RemoteFile file = cached(bytes)) {
      file.copy(
          out,
          written -> {
            assertEquals(out.size(), written);
            progress.add(written);
          });
    }
    assertEquals(Arrays.asList((long) Desktop.BLOCK, (long) bytes.length), progress);
    assertArrayEquals(bytes, out.toByteArray());
  }

  @Test
  public void emptyFileDoesNotReportUnwrittenBytes() throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try (Desktop.RemoteFile file = cached(new byte[0])) {
      file.copy(out, written -> fail("Empty file reported a write"));
    }
    assertEquals(0, out.size());
  }

  @Test
  public void failedWriteDoesNotAdvanceProgress() throws IOException {
    List<Long> progress = new ArrayList<>();
    OutputStream out =
        new OutputStream() {
          public void write(int b) {
            throw new AssertionError();
          }

          public void write(byte[] b, int off, int len) throws IOException {
            if (len != Desktop.BLOCK) throw new IOException("Disk full");
          }
        };
    try (Desktop.RemoteFile file = cached(new byte[Desktop.BLOCK + 1])) {
      assertThrows(IOException.class, () -> file.copy(out, progress::add));
    }
    assertEquals(Collections.singletonList((long) Desktop.BLOCK), progress);
  }
}
