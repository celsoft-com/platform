// An idle pooled connection that closes emits "error" on its pool, and with no listener that is an
// uncaught error that ends the process. Two are expected: a connection Postgres ended on purpose
// (57P01, as when a test's database is dropped), and one closing after its own pool was ended, as
// at the end of every request, which workerd reports as an error. Any other loss is logged.
export function quietOnTermination<P extends { ending: boolean; on(event: "error", listener: (error: Error & { code?: string }) => void): unknown }>(pool: P): P {
  pool.on("error", (error) => {
    if (!pool.ending && error.code !== "57P01") console.error(`database connection lost: ${error.message}`);
  });
  return pool;
}
