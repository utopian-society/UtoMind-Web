use std::fs::OpenOptions;
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;

use opaque_ke::ServerSetup;
use opaque_lab::LabSuite;
use rand_core::OsRng;
use zeroize::Zeroizing;

fn main() -> io::Result<()> {
    let path = std::env::args_os().nth(1).ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "provide a new .dev.vars path")
    })?;
    let setup = ServerSetup::<LabSuite>::new(&mut OsRng);
    let encoded = Zeroizing::new(hex::encode(setup.serialize()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    writeln!(file, "OPAQUE_SERVER_SETUP={}", encoded.as_str())
}
