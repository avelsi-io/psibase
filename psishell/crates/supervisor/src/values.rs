//! Conversion between JSON and component-model values.
//!
//! JSON is the form in which a view names arguments and receives results.
//! Records use their WIT field names verbatim (kebab-case), variants are
//! `{"tag": name, "val": payload}`, and options are `null` or the bare value.

use anyhow::{Context as _, Result, bail};
use serde_json::{Map, Number, Value};
use wasmtime::component::Val;
use wasmtime::component::types::Type;

pub fn json_to_val(json: &Value, ty: &Type) -> Result<Val> {
    Ok(match ty {
        Type::Bool => Val::Bool(json.as_bool().context("expected a boolean")?),
        Type::S8 => Val::S8(integer(json)?),
        Type::U8 => Val::U8(integer(json)?),
        Type::S16 => Val::S16(integer(json)?),
        Type::U16 => Val::U16(integer(json)?),
        Type::S32 => Val::S32(integer(json)?),
        Type::U32 => Val::U32(integer(json)?),
        Type::S64 => Val::S64(integer(json)?),
        Type::U64 => Val::U64(integer(json)?),
        Type::Float32 => Val::Float32(json.as_f64().context("expected a number")? as f32),
        Type::Float64 => Val::Float64(json.as_f64().context("expected a number")?),
        Type::Char => {
            let text = json.as_str().context("expected a one-character string")?;
            let mut chars = text.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => Val::Char(c),
                _ => bail!("expected a one-character string"),
            }
        }
        Type::String => Val::String(json.as_str().context("expected a string")?.to_string()),
        Type::List(list) => {
            let element = list.ty();
            let items = json.as_array().context("expected an array")?;
            Val::List(
                items
                    .iter()
                    .map(|item| json_to_val(item, &element))
                    .collect::<Result<_>>()?,
            )
        }
        Type::Record(record) => {
            let object = json.as_object().context("expected an object")?;
            let mut fields = Vec::new();
            for field in record.fields() {
                // A missing key is treated as null so optional fields can be omitted.
                let value = object.get(field.name).unwrap_or(&Value::Null);
                let value = json_to_val(value, &field.ty)
                    .with_context(|| format!("in field {:?}", field.name))?;
                fields.push((field.name.to_string(), value));
            }
            Val::Record(fields)
        }
        Type::Tuple(tuple) => {
            let items = json.as_array().context("expected an array")?;
            if items.len() != tuple.types().len() {
                bail!("expected an array of {} items", tuple.types().len());
            }
            Val::Tuple(
                items
                    .iter()
                    .zip(tuple.types())
                    .map(|(item, ty)| json_to_val(item, &ty))
                    .collect::<Result<_>>()?,
            )
        }
        Type::Variant(variant) => {
            let object = json.as_object().context("expected {\"tag\": …}")?;
            let tag = object
                .get("tag")
                .and_then(Value::as_str)
                .context("expected a string \"tag\"")?;
            let case = variant
                .cases()
                .find(|case| case.name == tag)
                .with_context(|| format!("unknown variant case {tag:?}"))?;
            let payload = match &case.ty {
                Some(ty) => Some(Box::new(json_to_val(
                    object.get("val").unwrap_or(&Value::Null),
                    ty,
                )?)),
                None => None,
            };
            Val::Variant(tag.to_string(), payload)
        }
        Type::Enum(enumeration) => {
            let name = json.as_str().context("expected an enum case name")?;
            if !enumeration.names().any(|candidate| candidate == name) {
                bail!("unknown enum case {name:?}");
            }
            Val::Enum(name.to_string())
        }
        Type::Option(option) => {
            if json.is_null() {
                Val::Option(None)
            } else {
                Val::Option(Some(Box::new(json_to_val(json, &option.ty())?)))
            }
        }
        Type::Result(result) => {
            let object = json
                .as_object()
                .context("expected {\"ok\": …} or {\"err\": …}")?;
            if let Some(ok) = object.get("ok") {
                Val::Result(Ok(match result.ok() {
                    Some(ty) => Some(Box::new(json_to_val(ok, &ty)?)),
                    None => None,
                }))
            } else if let Some(err) = object.get("err") {
                Val::Result(Err(match result.err() {
                    Some(ty) => Some(Box::new(json_to_val(err, &ty)?)),
                    None => None,
                }))
            } else {
                bail!("expected {{\"ok\": …}} or {{\"err\": …}}");
            }
        }
        Type::Flags(flags) => {
            let items = json.as_array().context("expected an array of flag names")?;
            let mut names = Vec::new();
            for item in items {
                let name = item.as_str().context("expected a flag name")?;
                if !flags.names().any(|candidate| candidate == name) {
                    bail!("unknown flag {name:?}");
                }
                names.push(name.to_string());
            }
            Val::Flags(names)
        }
        Type::Own(_) | Type::Borrow(_) => bail!("resources cannot be passed as JSON"),
        _ => bail!("unsupported parameter type"),
    })
}

pub fn val_to_json(val: &Val) -> Result<Value> {
    Ok(match val {
        Val::Bool(value) => Value::Bool(*value),
        Val::S8(value) => Value::from(*value),
        Val::U8(value) => Value::from(*value),
        Val::S16(value) => Value::from(*value),
        Val::U16(value) => Value::from(*value),
        Val::S32(value) => Value::from(*value),
        Val::U32(value) => Value::from(*value),
        Val::S64(value) => Value::from(*value),
        Val::U64(value) => Value::from(*value),
        Val::Float32(value) => float(f64::from(*value)),
        Val::Float64(value) => float(*value),
        Val::Char(value) => Value::String(value.to_string()),
        Val::String(value) => Value::String(value.clone()),
        Val::List(items) | Val::Tuple(items) => {
            Value::Array(items.iter().map(val_to_json).collect::<Result<_>>()?)
        }
        Val::Record(fields) => {
            let mut object = Map::new();
            for (name, value) in fields {
                object.insert(name.clone(), val_to_json(value)?);
            }
            Value::Object(object)
        }
        Val::Variant(tag, payload) => {
            let mut object = Map::new();
            object.insert("tag".into(), Value::String(tag.clone()));
            if let Some(payload) = payload {
                object.insert("val".into(), val_to_json(payload)?);
            }
            Value::Object(object)
        }
        Val::Enum(name) => Value::String(name.clone()),
        Val::Option(None) => Value::Null,
        Val::Option(Some(value)) => val_to_json(value)?,
        Val::Result(result) => {
            let (key, payload) = match result {
                Ok(payload) => ("ok", payload),
                Err(payload) => ("err", payload),
            };
            let mut object = Map::new();
            object.insert(
                key.into(),
                match payload {
                    Some(payload) => val_to_json(payload)?,
                    None => Value::Null,
                },
            );
            Value::Object(object)
        }
        Val::Flags(names) => Value::Array(names.iter().cloned().map(Value::String).collect()),
        Val::Resource(_) => bail!("resources cannot be returned as JSON"),
        _ => bail!("unsupported result type"),
    })
}

fn integer<T: TryFrom<i128>>(json: &Value) -> Result<T> {
    let wide: i128 = if let Some(value) = json.as_i64() {
        value.into()
    } else if let Some(value) = json.as_u64() {
        value.into()
    } else {
        bail!("expected an integer");
    };
    T::try_from(wide).map_err(|_| anyhow::anyhow!("integer {wide} is out of range"))
}

fn float(value: f64) -> Value {
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}
