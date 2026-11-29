use opaque_ke::{
    ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialResponse, RegistrationResponse,
};
use rand_core::OsRng;
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

use crate::{CONTEXT, LabSuite};

#[wasm_bindgen]
pub struct ClientProof {
    message: Vec<u8>,
    export_key: Zeroizing<Vec<u8>>,
}

#[wasm_bindgen]
impl ClientProof {
    pub fn message(&self) -> Vec<u8> {
        self.message.clone()
    }

    pub fn export_key(&self) -> Vec<u8> {
        self.export_key.to_vec()
    }
}

#[wasm_bindgen]
pub struct Registration {
    state: ClientRegistration<LabSuite>,
    request: Vec<u8>,
}

#[wasm_bindgen]
impl Registration {
    pub fn start(passphrase: &[u8]) -> Result<Registration, JsError> {
        let start = ClientRegistration::start(&mut OsRng, passphrase).map_err(protocol_error)?;
        Ok(Self {
            state: start.state,
            request: start.message.serialize().to_vec(),
        })
    }

    pub fn request(&self) -> Vec<u8> {
        self.request.clone()
    }

    pub fn finish(self, passphrase: &[u8], response: &[u8]) -> Result<ClientProof, JsError> {
        let response = RegistrationResponse::deserialize(response).map_err(protocol_error)?;
        let mut proof = self
            .state
            .finish(
                &mut OsRng,
                passphrase,
                response,
                ClientRegistrationFinishParameters::default(),
            )
            .map_err(protocol_error)?;
        let result = ClientProof {
            message: proof.message.serialize().to_vec(),
            export_key: Zeroizing::new(proof.export_key.to_vec()),
        };
        proof.export_key.zeroize();
        Ok(result)
    }
}

#[wasm_bindgen]
pub struct Login {
    state: ClientLogin<LabSuite>,
    request: Vec<u8>,
}

#[wasm_bindgen]
impl Login {
    pub fn start(passphrase: &[u8]) -> Result<Login, JsError> {
        let start = ClientLogin::start(&mut OsRng, passphrase).map_err(protocol_error)?;
        Ok(Self {
            state: start.state,
            request: start.message.serialize().to_vec(),
        })
    }

    pub fn request(&self) -> Vec<u8> {
        self.request.clone()
    }

    pub fn finish(self, passphrase: &[u8], response: &[u8]) -> Result<ClientProof, JsError> {
        let response = CredentialResponse::deserialize(response).map_err(protocol_error)?;
        let mut proof = self
            .state
            .finish(
                &mut OsRng,
                passphrase,
                response,
                ClientLoginFinishParameters::new(Some(CONTEXT), Default::default(), None),
            )
            .map_err(protocol_error)?;
        // The shared session key never crosses the WASM interface.
        let result = ClientProof {
            message: proof.message.serialize().to_vec(),
            export_key: Zeroizing::new(proof.export_key.to_vec()),
        };
        proof.export_key.zeroize();
        proof.session_key.zeroize();
        Ok(result)
    }
}

fn protocol_error(_: opaque_ke::errors::ProtocolError) -> JsError {
    JsError::new("OPAQUE rejected the exchange")
}
